/*
 * darwin-clonefile — macOS APFS directory clone helper for `agent-kit snapshot`.
 *
 * Uses Apple's clonefile(2) syscall so copying/cloning large node_modules trees
 * (15k+ files) runs in a few hundred milliseconds with independent CoW inodes
 * instead of tens of seconds of per-file syscalls.
 *
 * Usage:
 *   darwin-clonefile deref  <src-dir> <dst-dir>
 *       Clone <src-dir> to <dst-dir>, dereferencing all symlinks (top-level,
 *       @scope packages, and nested symlinks) into independent CoW copies.
 *   darwin-clonefile strict <src-dir> <dst-dir>
 *       Clone published snapshot <src-dir> to <dst-dir> while verifying it
 *       holds only regular files and directories (no symlinks/special files).
 *
 * Exit codes:
 *   0  — success
 *   75 — clonefile unsupported or cross-device (caller should fall back)
 *   1  — validation or filesystem error (caller must fail closed)
 */
#include <dirent.h>
#include <errno.h>
#include <limits.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/clonefile.h>
#include <sys/stat.h>
#include <unistd.h>

#define EXIT_FALLBACK 75
#define WORKER_THREADS 12
#define MAX_DEREF_DEPTH 64
#define MAX_DIR_DEPTH 512

static int is_fallback_errno(int e) {
    return e == ENOTSUP || e == EXDEV || e == ENOSYS || e == EOPNOTSUPP;
}

static const char *err_str(int e, char *buf, size_t cap) {
    if (strerror_r(e, buf, cap) == 0) return buf;
    snprintf(buf, cap, "errno %d", e);
    return buf;
}

typedef struct {
    char *dst;
    char *src; // real source directory corresponding to dst (NULL in strict mode)
    int dir_depth;
    int deref_depth;
} WorkItem;

typedef struct {
    WorkItem *items;
    size_t head, tail, cap;
    int active;
    int reject_links;
    int failed;
    int err;
    char reason[256];
    pthread_mutex_t mu;
    pthread_cond_t cv;
} Queue;

static void q_fail(Queue *q, int err, const char *msg) {
    if (!q->failed) {
        char ebuf[128];
        q->failed = 1;
        q->err = err;
        snprintf(q->reason, sizeof(q->reason), "%s", msg ? msg : err_str(err, ebuf, sizeof(ebuf)));
        pthread_cond_broadcast(&q->cv);
    }
}

static void q_push(Queue *q, const char *dst, const char *src, int dir_depth, int deref_depth) {
    if (q->failed) return;
    if (q->tail == q->cap) {
        if (q->head > 0) {
            size_t n = q->tail - q->head;
            memmove(q->items, q->items + q->head, n * sizeof(WorkItem));
            q->head = 0;
            q->tail = n;
        }
        if (q->tail == q->cap) {
            size_t next_cap = q->cap ? q->cap * 2 : 1024;
            WorkItem *grown = realloc(q->items, next_cap * sizeof(WorkItem));
            if (!grown) {
                q_fail(q, ENOMEM, "out of memory");
                return;
            }
            q->items = grown;
            q->cap = next_cap;
        }
    }
    char *dst_copy = strdup(dst);
    char *src_copy = src ? strdup(src) : NULL;
    if (!dst_copy || (src && !src_copy)) {
        free(dst_copy);
        free(src_copy);
        q_fail(q, ENOMEM, "out of memory");
        return;
    }
    q->items[q->tail].dst = dst_copy;
    q->items[q->tail].src = src_copy;
    q->items[q->tail].dir_depth = dir_depth;
    q->items[q->tail].deref_depth = deref_depth;
    q->tail++;
}

static void *walk_worker(void *arg) {
    Queue *q = (Queue *)arg;
    char dp[PATH_MAX];
    char sp[PATH_MAX];
    char real_target[PATH_MAX];
    char ebuf[128];

    for (;;) {
        pthread_mutex_lock(&q->mu);
        while (q->head == q->tail && q->active > 0 && !q->failed) {
            pthread_cond_wait(&q->cv, &q->mu);
        }
        if (q->failed || (q->head == q->tail && q->active == 0)) {
            pthread_mutex_unlock(&q->mu);
            return NULL;
        }
        WorkItem item = q->items[q->head++];
        q->active++;
        pthread_mutex_unlock(&q->mu);

        int local_err = 0;
        char local_msg[256] = "";
        char **link_names = NULL;
        size_t nlinks = 0, link_cap = 0;

        if (item.deref_depth > MAX_DEREF_DEPTH) {
            local_err = ELOOP;
            snprintf(local_msg, sizeof(local_msg), "symlink nesting too deep at %s", item.dst);
        } else if (item.dir_depth > MAX_DIR_DEPTH) {
            local_err = ELOOP;
            snprintf(local_msg, sizeof(local_msg), "directory nesting too deep at %s", item.dst);
        } else {
            // Read-only pass: collect symlink names without mutating item.dst
            // while the DIR stream is open (mutating during readdir is UB).
            DIR *dir = opendir(item.dst);
            if (!dir) {
                local_err = errno;
                snprintf(local_msg, sizeof(local_msg), "cannot read %s: %s", item.dst, err_str(local_err, ebuf, sizeof(ebuf)));
            } else {
                struct dirent *e;
                while ((e = readdir(dir))) {
                    if (e->d_name[0] == '.' &&
                        (e->d_name[1] == '\0' || (e->d_name[1] == '.' && e->d_name[2] == '\0'))) {
                        continue;
                    }
                    int dn = snprintf(dp, sizeof(dp), "%s/%s", item.dst, e->d_name);
                    if (dn < 0 || (size_t)dn >= sizeof(dp)) {
                        local_err = ENAMETOOLONG;
                        snprintf(local_msg, sizeof(local_msg), "path too long under %s", item.dst);
                        break;
                    }
                    const char *src_entry = NULL;
                    if (item.src) {
                        int sn = snprintf(sp, sizeof(sp), "%s/%s", item.src, e->d_name);
                        if (sn < 0 || (size_t)sn >= sizeof(sp)) {
                            local_err = ENAMETOOLONG;
                            snprintf(local_msg, sizeof(local_msg), "path too long under %s", item.src);
                            break;
                        }
                        src_entry = sp;
                    }
                    unsigned char t = e->d_type;
                    if (t == DT_UNKNOWN) {
                        struct stat st;
                        if (lstat(dp, &st) != 0) {
                            local_err = errno;
                            snprintf(local_msg, sizeof(local_msg), "cannot stat %s: %s", dp, err_str(local_err, ebuf, sizeof(ebuf)));
                            break;
                        }
                        if (S_ISDIR(st.st_mode)) t = DT_DIR;
                        else if (S_ISLNK(st.st_mode)) t = DT_LNK;
                        else if (S_ISREG(st.st_mode)) t = DT_REG;
                    }
                    if (t == DT_DIR) {
                        pthread_mutex_lock(&q->mu);
                        q_push(q, dp, src_entry, item.dir_depth + 1, item.deref_depth);
                        pthread_cond_signal(&q->cv);
                        pthread_mutex_unlock(&q->mu);
                    } else if (t == DT_LNK) {
                        if (q->reject_links) {
                            local_err = EINVAL;
                            snprintf(local_msg, sizeof(local_msg),
                                     "cannot link %s: a published snapshot holds only directories and files", dp);
                            break;
                        }
                        if (nlinks == link_cap) {
                            size_t next_cap = link_cap ? link_cap * 2 : 16;
                            char **grown = realloc(link_names, next_cap * sizeof(char *));
                            if (!grown) {
                                local_err = ENOMEM;
                                snprintf(local_msg, sizeof(local_msg), "out of memory");
                                break;
                            }
                            link_names = grown;
                            link_cap = next_cap;
                        }
                        char *name_copy = strdup(e->d_name);
                        if (!name_copy) {
                            local_err = ENOMEM;
                            snprintf(local_msg, sizeof(local_msg), "out of memory");
                            break;
                        }
                        link_names[nlinks++] = name_copy;
                    } else if (t != DT_REG) {
                        local_err = EINVAL;
                        snprintf(local_msg, sizeof(local_msg),
                                 "cannot copy %s: it is not a regular file or directory", dp);
                        break;
                    }
                }
                closedir(dir);
            }
        }

        // Mutating pass: dereference collected symlinks only after closedir().
        if (!local_err && nlinks > 0) {
            int restored_mode = -1;
            struct stat dst_st;
            if (stat(item.dst, &dst_st) == 0 && (dst_st.st_mode & 0700) != 0700) {
                restored_mode = (int)(dst_st.st_mode & 07777);
                chmod(item.dst, (mode_t)(restored_mode | 0700));
            }
            for (size_t i = 0; i < nlinks; i++) {
                const char *name = link_names[i];
                snprintf(dp, sizeof(dp), "%s/%s", item.dst, name);
                const char *src_entry = dp;
                if (item.src) {
                    snprintf(sp, sizeof(sp), "%s/%s", item.src, name);
                    src_entry = sp;
                }
                // Resolve relative to the original source tree so symlinks pointing
                // outside the cloned package still resolve to their real target.
                if (!realpath(src_entry, real_target)) {
                    local_err = errno;
                    snprintf(local_msg, sizeof(local_msg), "cannot resolve symlink %s: %s",
                             src_entry, err_str(local_err, ebuf, sizeof(ebuf)));
                    break;
                }
                struct stat st;
                if (stat(real_target, &st) != 0 || (!S_ISREG(st.st_mode) && !S_ISDIR(st.st_mode))) {
                    local_err = EINVAL;
                    snprintf(local_msg, sizeof(local_msg),
                             "cannot copy %s: it is not a regular file or directory", src_entry);
                    break;
                }
                if (unlink(dp) != 0 || clonefile(real_target, dp, 0) != 0) {
                    local_err = errno;
                    snprintf(local_msg, sizeof(local_msg), "clonefile %s failed: %s",
                             dp, err_str(local_err, ebuf, sizeof(ebuf)));
                    break;
                }
                if (S_ISDIR(st.st_mode)) {
                    pthread_mutex_lock(&q->mu);
                    q_push(q, dp, real_target, item.dir_depth + 1, item.deref_depth + 1);
                    pthread_cond_signal(&q->cv);
                    pthread_mutex_unlock(&q->mu);
                }
            }
            if (restored_mode >= 0) {
                chmod(item.dst, (mode_t)restored_mode);
            }
        }

        for (size_t i = 0; i < nlinks; i++) free(link_names[i]);
        free(link_names);
        free(item.dst);
        free(item.src);

        pthread_mutex_lock(&q->mu);
        q->active--;
        if (local_err) {
            q_fail(q, local_err, local_msg);
        } else if (q->head == q->tail && q->active == 0) {
            pthread_cond_broadcast(&q->cv);
        }
        pthread_mutex_unlock(&q->mu);
    }
}

static int parallel_walk(const char *root, int reject_links, char *err_buf, size_t err_cap) {
    Queue q = {0};
    q.reject_links = reject_links;
    pthread_mutex_init(&q.mu, NULL);
    pthread_cond_init(&q.cv, NULL);
    q_push(&q, root, NULL, 0, 0);

    pthread_t th[WORKER_THREADS];
    int started = 0;
    for (int i = 0; i < WORKER_THREADS; i++) {
        if (pthread_create(&th[i], NULL, walk_worker, &q) == 0) started++;
    }
    if (started == 0 && !q.failed) walk_worker(&q);
    for (int i = 0; i < started; i++) pthread_join(th[i], NULL);

    for (size_t i = q.head; i < q.tail; i++) {
        free(q.items[i].dst);
        free(q.items[i].src);
    }
    free(q.items);
    pthread_mutex_destroy(&q.mu);
    pthread_cond_destroy(&q.cv);

    if (q.failed) {
        if (err_buf && err_cap > 0) snprintf(err_buf, err_cap, "%s", q.reason);
        errno = q.err;
        return -1;
    }
    return 0;
}

typedef struct {
    char src[PATH_MAX];
    char dst[PATH_MAX];
    int is_dir;
    int err;
} CloneJob;

typedef struct {
    CloneJob *jobs;
    size_t njobs;
    size_t next;
    pthread_mutex_t mu;
    Queue *walk_q;
} ClonePool;

static void *clone_pool_worker(void *arg) {
    ClonePool *pool = (ClonePool *)arg;
    char ebuf[128];
    for (;;) {
        pthread_mutex_lock(&pool->mu);
        if (pool->next >= pool->njobs) {
            pthread_mutex_unlock(&pool->mu);
            return NULL;
        }
        CloneJob *job = &pool->jobs[pool->next++];
        pthread_mutex_unlock(&pool->mu);

        if (clonefile(job->src, job->dst, 0) != 0) {
            job->err = errno;
            if (pool->walk_q) {
                pthread_mutex_lock(&pool->walk_q->mu);
                pool->walk_q->active--;
                q_fail(pool->walk_q, job->err, err_str(job->err, ebuf, sizeof(ebuf)));
                pthread_mutex_unlock(&pool->walk_q->mu);
            }
            continue;
        }
        if (pool->walk_q) {
            pthread_mutex_lock(&pool->walk_q->mu);
            if (job->is_dir && !pool->walk_q->failed) {
                q_push(pool->walk_q, job->dst, job->src, 0, 0);
            }
            pool->walk_q->active--;
            if (pool->walk_q->head == pool->walk_q->tail && pool->walk_q->active == 0) {
                pthread_cond_broadcast(&pool->walk_q->cv);
            } else {
                pthread_cond_signal(&pool->walk_q->cv);
            }
            pthread_mutex_unlock(&pool->walk_q->mu);
        }
    }
}

static void *single_clone_worker(void *arg) {
    CloneJob *job = (CloneJob *)arg;
    if (clonefile(job->src, job->dst, 0) != 0) job->err = errno;
    return NULL;
}

typedef struct {
    char dst[PATH_MAX];
    mode_t mode;
} DirMode;

typedef struct {
    CloneJob *jobs;
    size_t njobs, job_cap;
    DirMode *dirs;
    size_t ndirs, dir_cap;
} DerefPlan;

static int plan_collect(DerefPlan *plan, const char *src, const char *dst, int depth, char *err_buf, size_t err_cap) {
    char ebuf[128];
    struct stat st;
    if (stat(src, &st) != 0 || !S_ISDIR(st.st_mode)) {
        snprintf(err_buf, err_cap, "cannot copy %s: not a directory", src);
        errno = EINVAL;
        return -1;
    }
    if (mkdir(dst, 0700) != 0) {
        int saved = errno;
        snprintf(err_buf, err_cap, "mkdir %s: %s", dst, err_str(saved, ebuf, sizeof(ebuf)));
        errno = saved;
        return -1;
    }
    if (plan->ndirs == plan->dir_cap) {
        size_t next_cap = plan->dir_cap ? plan->dir_cap * 2 : 16;
        DirMode *grown = realloc(plan->dirs, next_cap * sizeof(DirMode));
        if (!grown) {
            snprintf(err_buf, err_cap, "out of memory");
            errno = ENOMEM;
            return -1;
        }
        plan->dirs = grown;
        plan->dir_cap = next_cap;
    }
    int dn = snprintf(plan->dirs[plan->ndirs].dst, sizeof(plan->dirs[plan->ndirs].dst), "%s", dst);
    if (dn < 0 || (size_t)dn >= sizeof(plan->dirs[plan->ndirs].dst)) {
        snprintf(err_buf, err_cap, "path too long: %s", dst);
        errno = ENAMETOOLONG;
        return -1;
    }
    plan->dirs[plan->ndirs].mode = st.st_mode & 07777;
    plan->ndirs++;

    DIR *dir = opendir(src);
    if (!dir) {
        int saved = errno;
        snprintf(err_buf, err_cap, "opendir %s: %s", src, err_str(saved, ebuf, sizeof(ebuf)));
        errno = saved;
        return -1;
    }
    struct dirent *e;
    char sp[PATH_MAX], dp[PATH_MAX], real_s[PATH_MAX];
    while ((e = readdir(dir))) {
        if (e->d_name[0] == '.' &&
            (e->d_name[1] == '\0' || (e->d_name[1] == '.' && e->d_name[2] == '\0'))) {
            continue;
        }
        int sn = snprintf(sp, sizeof(sp), "%s/%s", src, e->d_name);
        int pn = snprintf(dp, sizeof(dp), "%s/%s", dst, e->d_name);
        if (sn < 0 || (size_t)sn >= sizeof(sp) || pn < 0 || (size_t)pn >= sizeof(dp)) {
            snprintf(err_buf, err_cap, "path too long under %s", src);
            closedir(dir);
            errno = ENAMETOOLONG;
            return -1;
        }
        struct stat lst;
        if (lstat(sp, &lst) != 0) {
            int saved = errno;
            snprintf(err_buf, err_cap, "lstat %s: %s", sp, err_str(saved, ebuf, sizeof(ebuf)));
            closedir(dir);
            errno = saved;
            return -1;
        }
        if (depth == 0 && S_ISDIR(lst.st_mode) && e->d_name[0] == '@') {
            if (plan_collect(plan, sp, dp, depth + 1, err_buf, err_cap) != 0) {
                int saved = errno;
                closedir(dir);
                errno = saved;
                return -1;
            }
            continue;
        }
        if (!realpath(sp, real_s)) {
            int saved = errno;
            snprintf(err_buf, err_cap, "cannot resolve %s: %s", sp, err_str(saved, ebuf, sizeof(ebuf)));
            closedir(dir);
            errno = saved;
            return -1;
        }
        struct stat tst;
        if (stat(real_s, &tst) != 0 || (!S_ISREG(tst.st_mode) && !S_ISDIR(tst.st_mode))) {
            snprintf(err_buf, err_cap, "cannot copy %s: it is not a regular file or directory", sp);
            closedir(dir);
            errno = EINVAL;
            return -1;
        }
        if (plan->njobs == plan->job_cap) {
            size_t next_cap = plan->job_cap ? plan->job_cap * 2 : 32;
            CloneJob *grown = realloc(plan->jobs, next_cap * sizeof(CloneJob));
            if (!grown) {
                snprintf(err_buf, err_cap, "out of memory");
                closedir(dir);
                errno = ENOMEM;
                return -1;
            }
            plan->jobs = grown;
            plan->job_cap = next_cap;
        }
        CloneJob *job = &plan->jobs[plan->njobs++];
        snprintf(job->src, sizeof(job->src), "%s", real_s);
        snprintf(job->dst, sizeof(job->dst), "%s", dp);
        job->is_dir = S_ISDIR(tst.st_mode) ? 1 : 0;
        job->err = 0;
    }
    closedir(dir);
    return 0;
}

static int run_deref(const char *src, const char *dst) {
    DerefPlan plan = {0};
    char err_buf[256] = "";
    char ebuf[128];
    if (plan_collect(&plan, src, dst, 0, err_buf, sizeof(err_buf)) != 0) {
        int saved = errno;
        fprintf(stderr, "%s\n", err_buf);
        free(plan.jobs);
        free(plan.dirs);
        return is_fallback_errno(saved) ? EXIT_FALLBACK : 1;
    }

    // Pipeline bounded top-level clonefile workers with the 12-thread symlink-deref
    // pool: each cloned package directory enters the walk queue as soon as its own
    // clonefile finishes, overlapping with larger sibling clones.
    Queue q = {0};
    q.reject_links = 0;
    q.active = (int)plan.njobs;
    pthread_mutex_init(&q.mu, NULL);
    pthread_cond_init(&q.cv, NULL);

    pthread_t walk_th[WORKER_THREADS];
    int walk_started = 0;
    if (plan.njobs > 0) {
        for (int i = 0; i < WORKER_THREADS; i++) {
            if (pthread_create(&walk_th[i], NULL, walk_worker, &q) == 0) walk_started++;
        }
    }

    ClonePool pool = { .jobs = plan.jobs, .njobs = plan.njobs, .next = 0, .walk_q = &q };
    pthread_mutex_init(&pool.mu, NULL);
    int clone_n = (int)(plan.njobs < WORKER_THREADS ? plan.njobs : WORKER_THREADS);
    pthread_t clone_th[WORKER_THREADS];
    int clone_started = 0;
    for (int i = 0; i < clone_n; i++) {
        if (pthread_create(&clone_th[i], NULL, clone_pool_worker, &pool) == 0) clone_started++;
    }
    if (clone_started == 0 && plan.njobs > 0) clone_pool_worker(&pool);
    for (int i = 0; i < clone_started; i++) pthread_join(clone_th[i], NULL);
    pthread_mutex_destroy(&pool.mu);

    int first_err = 0;
    const char *err_dst = NULL;
    for (size_t i = 0; i < plan.njobs; i++) {
        if (plan.jobs[i].err && !first_err) {
            first_err = plan.jobs[i].err;
            err_dst = plan.jobs[i].dst;
        }
    }

    if (walk_started == 0 && plan.njobs > 0 && !q.failed) walk_worker(&q);
    for (int i = 0; i < walk_started; i++) pthread_join(walk_th[i], NULL);
    for (size_t i = q.head; i < q.tail; i++) {
        free(q.items[i].dst);
        free(q.items[i].src);
    }
    free(q.items);
    pthread_mutex_destroy(&q.mu);
    pthread_cond_destroy(&q.cv);

    if (first_err) {
        fprintf(stderr, "clonefile %s failed: %s\n", err_dst ? err_dst : dst, err_str(first_err, ebuf, sizeof(ebuf)));
        free(plan.jobs);
        free(plan.dirs);
        return is_fallback_errno(first_err) ? EXIT_FALLBACK : 1;
    }
    if (q.failed) {
        fprintf(stderr, "%s\n", q.reason[0] ? q.reason : err_str(q.err, ebuf, sizeof(ebuf)));
        free(plan.jobs);
        free(plan.dirs);
        return is_fallback_errno(q.err) ? EXIT_FALLBACK : 1;
    }

    for (size_t i = plan.ndirs; i > 0; i--) {
        chmod(plan.dirs[i - 1].dst, plan.dirs[i - 1].mode);
    }
    free(plan.jobs);
    free(plan.dirs);
    return 0;
}

static int run_strict(const char *src, const char *dst) {
    char ebuf[128];
    struct stat st;
    if (lstat(src, &st) != 0 || !S_ISDIR(st.st_mode)) {
        fprintf(stderr, "cannot link %s: a published snapshot holds only directories and files\n", src);
        return 1;
    }
    // Overlap clonefile(src, dst) with parallel read-only validation of src.
    CloneJob job = {0};
    int sn = snprintf(job.src, sizeof(job.src), "%s", src);
    int dn = snprintf(job.dst, sizeof(job.dst), "%s", dst);
    if (sn < 0 || (size_t)sn >= sizeof(job.src) || dn < 0 || (size_t)dn >= sizeof(job.dst)) {
        fprintf(stderr, "path too long\n");
        return 1;
    }
    pthread_t clone_th;
    int clone_async = (pthread_create(&clone_th, NULL, single_clone_worker, &job) == 0);
    if (!clone_async) single_clone_worker(&job);

    char err_buf[256] = "";
    int walk_rc = parallel_walk(src, 1, err_buf, sizeof(err_buf));
    int walk_err = errno;

    if (clone_async) pthread_join(clone_th, NULL);

    if (job.err) {
        fprintf(stderr, "clonefile %s -> %s failed: %s\n", src, dst, err_str(job.err, ebuf, sizeof(ebuf)));
        return is_fallback_errno(job.err) ? EXIT_FALLBACK : 1;
    }
    if (walk_rc != 0) {
        fprintf(stderr, "%s\n", err_buf[0] ? err_buf : err_str(walk_err, ebuf, sizeof(ebuf)));
        return is_fallback_errno(walk_err) ? EXIT_FALLBACK : 1;
    }
    return 0;
}

int main(int argc, char **argv) {
    if (argc != 4) {
        fprintf(stderr, "usage: darwin-clonefile <deref|strict> <src> <dst>\n");
        return 1;
    }
    if (strcmp(argv[1], "deref") == 0) return run_deref(argv[2], argv[3]);
    if (strcmp(argv[1], "strict") == 0) return run_strict(argv[2], argv[3]);
    fprintf(stderr, "unknown mode: %s\n", argv[1]);
    return 1;
}
