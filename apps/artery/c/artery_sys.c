/* SPDX-License-Identifier: GPL-3.0-or-later */
#define _GNU_SOURCE

#include "artery_sys.h"

#include <dlfcn.h>
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <locale.h>
#include <poll.h>
#include <pthread.h>
#include <pwd.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/eventfd.h>
#include <sys/inotify.h>
#include <sys/mman.h>
#include <sys/random.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

/* ---- PAM ABI definitions (minimal, avoids build-time libpam-dev dep) ---- */

#define ARTERY_PAM_SUCCESS 0
#define ARTERY_PAM_PROMPT_ECHO_OFF 1
#define ARTERY_PAM_PROMPT_ECHO_ON 2
#define ARTERY_PAM_ERROR_MSG 3
#define ARTERY_PAM_TEXT_INFO 4
#define ARTERY_PAM_CONV_ERR 19

struct artery_pam_message {
    int msg_style;
    const char *msg;
};

struct artery_pam_response {
    char *resp;
    int resp_retcode;
};

typedef int (*artery_pam_conv_fn)(
    int num_msg,
    const struct artery_pam_message **msg,
    struct artery_pam_response **resp,
    void *appdata_ptr
);

struct artery_pam_conv {
    artery_pam_conv_fn conv;
    void *appdata_ptr;
};

typedef void artery_pam_handle_t;

typedef int (*pam_start_fn)(
    const char *service_name,
    const char *user,
    const struct artery_pam_conv *pam_conversation,
    artery_pam_handle_t **pamh
);
typedef int (*pam_authenticate_fn)(artery_pam_handle_t *pamh, int flags);
typedef int (*pam_acct_mgmt_fn)(artery_pam_handle_t *pamh, int flags);
typedef int (*pam_end_fn)(artery_pam_handle_t *pamh, int pam_status);
typedef const char *(*pam_strerror_fn)(artery_pam_handle_t *pamh, int errnum);

struct ArteryPamHandle {
    void *dl;
    pam_start_fn start;
    pam_authenticate_fn authenticate;
    pam_acct_mgmt_fn acct_mgmt;
    pam_end_fn end;
    pam_strerror_fn strerror;
};

static void write_err(char *buf, size_t cap, const char *msg) {
    if (!buf || cap == 0) {
        return;
    }
    if (!msg) {
        buf[0] = '\0';
        return;
    }
    size_t n = strlen(msg);
    if (n >= cap) {
        n = cap - 1;
    }
    memcpy(buf, msg, n);
    buf[n] = '\0';
}

static int artery_pam_conversation(
    int num_msg,
    const struct artery_pam_message **msg,
    struct artery_pam_response **resp,
    void *appdata_ptr
) {
    if (num_msg <= 0 || !msg || !resp) {
        return ARTERY_PAM_CONV_ERR;
    }
    const char *password = (const char *)appdata_ptr;
    struct artery_pam_response *answers =
        (struct artery_pam_response *)calloc((size_t)num_msg, sizeof(*answers));
    if (!answers) {
        return ARTERY_PAM_CONV_ERR;
    }
    for (int i = 0; i < num_msg; i++) {
        if (!msg[i]) {
            continue;
        }
        int style = msg[i]->msg_style;
        if (style == ARTERY_PAM_PROMPT_ECHO_OFF || style == ARTERY_PAM_PROMPT_ECHO_ON) {
            if (!password) {
                for (int j = 0; j < i; j++) {
                    if (answers[j].resp) {
                        artery_sys_zero(answers[j].resp, strlen(answers[j].resp));
                        free(answers[j].resp);
                    }
                }
                free(answers);
                return ARTERY_PAM_CONV_ERR;
            }
            size_t len = strlen(password);
            char *copy = (char *)malloc(len + 1);
            if (!copy) {
                for (int j = 0; j < i; j++) {
                    if (answers[j].resp) {
                        artery_sys_zero(answers[j].resp, strlen(answers[j].resp));
                        free(answers[j].resp);
                    }
                }
                free(answers);
                return ARTERY_PAM_CONV_ERR;
            }
            memcpy(copy, password, len + 1);
            answers[i].resp = copy;
            answers[i].resp_retcode = 0;
        }
    }
    *resp = answers;
    return ARTERY_PAM_SUCCESS;
}

/* ---- Process & clocks ---- */

__attribute__((constructor))
static void artery_sys_ignore_sigpipe(void) {
    signal(SIGPIPE, SIG_IGN);
}

void artery_sys_exit_now(int32_t code) {
    _exit((int)code);
}

int32_t artery_sys_raise_nofile(uint32_t target_soft) {
    struct rlimit rl;
    if (getrlimit(RLIMIT_NOFILE, &rl) != 0) {
        return -errno;
    }
    rlim_t desired = (rlim_t)target_soft;
    if (rl.rlim_max != RLIM_INFINITY && desired > rl.rlim_max) {
        desired = rl.rlim_max;
    }
    if (rl.rlim_cur != RLIM_INFINITY && rl.rlim_cur < desired) {
        rl.rlim_cur = desired;
        if (setrlimit(RLIMIT_NOFILE, &rl) != 0) {
            return -errno;
        }
    }
    if (rl.rlim_cur == RLIM_INFINITY || rl.rlim_cur > (rlim_t)INT32_MAX) {
        return INT32_MAX;
    }
    return (int32_t)rl.rlim_cur;
}

uint32_t artery_sys_geteuid(void) {
    return (uint32_t)geteuid();
}

int32_t artery_sys_getpid(void) {
    return (int32_t)getpid();
}

uint64_t artery_sys_monotonic_ns(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) {
        return 0;
    }
    if (ts.tv_sec < 0) {
        return 0;
    }
    return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
}

int64_t artery_sys_realtime_sec(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_REALTIME, &ts) != 0) {
        return 0;
    }
    return (int64_t)ts.tv_sec;
}

/* ---- PAM dlopen authenticator ---- */

ArteryPamHandle *artery_pam_open(char *err_buf, size_t err_cap) {
    dlerror();
    void *dl = dlopen("libpam.so.0", RTLD_LAZY | RTLD_LOCAL);
    if (!dl) {
        const char *e = dlerror();
        write_err(err_buf, err_cap, e ? e : "dlopen(libpam.so.0) failed");
        return NULL;
    }

    ArteryPamHandle *h = (ArteryPamHandle *)calloc(1, sizeof(*h));
    if (!h) {
        dlclose(dl);
        write_err(err_buf, err_cap, "out of memory");
        return NULL;
    }
    h->dl = dl;
    h->start = (pam_start_fn)dlsym(dl, "pam_start");
    h->authenticate = (pam_authenticate_fn)dlsym(dl, "pam_authenticate");
    h->acct_mgmt = (pam_acct_mgmt_fn)dlsym(dl, "pam_acct_mgmt");
    h->end = (pam_end_fn)dlsym(dl, "pam_end");
    h->strerror = (pam_strerror_fn)dlsym(dl, "pam_strerror");

    if (!h->start || !h->authenticate || !h->acct_mgmt || !h->end || !h->strerror) {
        write_err(err_buf, err_cap, "missing required PAM symbol in libpam.so.0");
        dlclose(dl);
        free(h);
        return NULL;
    }
    write_err(err_buf, err_cap, "");
    return h;
}

void artery_pam_close(ArteryPamHandle *handle) {
    if (!handle) {
        return;
    }
    if (handle->dl) {
        dlclose(handle->dl);
    }
    free(handle);
}

int32_t artery_pam_authenticate(
    ArteryPamHandle *handle,
    const char *service,
    const char *user,
    const char *password,
    char *err_buf,
    size_t err_cap
) {
    if (!handle || !service || !user || !password) {
        write_err(err_buf, err_cap, "invalid PAM argument");
        return ARTERY_PAM_CONV_ERR;
    }
    struct artery_pam_conv conv;
    conv.conv = artery_pam_conversation;
    conv.appdata_ptr = (void *)password;

    artery_pam_handle_t *pamh = NULL;
    int rc = handle->start(service, user, &conv, &pamh);
    if (rc != ARTERY_PAM_SUCCESS || !pamh) {
        write_err(err_buf, err_cap, handle->strerror(pamh, rc));
        if (pamh) {
            handle->end(pamh, rc);
        }
        return (int32_t)rc;
    }

    rc = handle->authenticate(pamh, 0);
    if (rc == ARTERY_PAM_SUCCESS) {
        rc = handle->acct_mgmt(pamh, 0);
    }
    if (rc != ARTERY_PAM_SUCCESS) {
        write_err(err_buf, err_cap, handle->strerror(pamh, rc));
    } else {
        write_err(err_buf, err_cap, "");
    }
    handle->end(pamh, rc);
    return (int32_t)rc;
}

int32_t artery_sys_current_user(char *out_buf, size_t out_cap) {
    if (!out_buf || out_cap == 0) {
        return -EINVAL;
    }
    long buf_len = sysconf(_SC_GETPW_R_SIZE_MAX);
    if (buf_len <= 0 || buf_len > 65536) {
        buf_len = 16384;
    }
    char *scratch = (char *)malloc((size_t)buf_len);
    if (!scratch) {
        return -ENOMEM;
    }
    struct passwd pwd;
    struct passwd *result = NULL;
    int rc = getpwuid_r(geteuid(), &pwd, scratch, (size_t)buf_len, &result);
    if (rc != 0 || !result || !result->pw_name) {
        free(scratch);
        return rc != 0 ? -rc : -ENOENT;
    }
    size_t n = strlen(result->pw_name);
    if (n >= out_cap) {
        free(scratch);
        return -ENAMETOOLONG;
    }
    memcpy(out_buf, result->pw_name, n + 1);
    free(scratch);
    return (int32_t)n;
}

/* Strict PAM service name allowlist: [A-Za-z0-9._-]+ with no ".." substring. */
static int pam_service_name_valid(const char *service) {
    if (!service || !service[0] || strstr(service, "..") != NULL) {
        return 0;
    }
    for (const unsigned char *p = (const unsigned char *)service; *p; p++) {
        unsigned char c = *p;
        if (!((c >= 'A' && c <= 'Z') ||
              (c >= 'a' && c <= 'z') ||
              (c >= '0' && c <= '9') ||
              c == '.' || c == '_' || c == '-')) {
            return 0;
        }
    }
    return 1;
}

int32_t artery_sys_pam_service_exists(const char *service) {
    if (!pam_service_name_valid(service)) {
        return 0;
    }
    char path[256];
    int written = snprintf(path, sizeof(path), "/etc/pam.d/%s", service);
    if (written <= 0 || (size_t)written >= sizeof(path)) {
        return 0;
    }
    return access(path, R_OK) == 0 ? 1 : 0;
}

/* ---- Non-blocking serialized PAM worker thread ---- */

typedef struct {
    pthread_mutex_t mu;
    pthread_cond_t cv;
    int started;
    int busy;
    int has_job;
    int has_result;
    uint64_t job_gen;
    char job_service[64];
    char job_user[256];
    char *job_password;
    uint64_t res_gen;
    int32_t res_ok;
    char res_err[512];
} ArteryPamAsyncState;

static ArteryPamAsyncState g_pam_async = {
    .mu = PTHREAD_MUTEX_INITIALIZER,
    .cv = PTHREAD_COND_INITIALIZER,
    .started = 0,
    .busy = 0,
    .has_job = 0,
    .has_result = 0,
    .job_gen = 0,
    .job_password = NULL,
    .res_gen = 0,
    .res_ok = 0,
};

static void *artery_pam_worker_main(void *arg) {
    (void)arg;
    ArteryPamHandle *handle = NULL;
    char open_err[512] = {0};
    for (;;) {
        pthread_mutex_lock(&g_pam_async.mu);
        while (!g_pam_async.has_job) {
            pthread_cond_wait(&g_pam_async.cv, &g_pam_async.mu);
        }
        uint64_t gen = g_pam_async.job_gen;
        char service[64];
        char user[256];
        memcpy(service, g_pam_async.job_service, sizeof(service));
        memcpy(user, g_pam_async.job_user, sizeof(user));
        char *pw = g_pam_async.job_password;
        g_pam_async.job_password = NULL;
        g_pam_async.has_job = 0;
        pthread_mutex_unlock(&g_pam_async.mu);

        char err[512] = {0};
        int32_t ok = 0;
        if (!handle) {
            handle = artery_pam_open(open_err, sizeof(open_err));
        }
        if (!handle) {
            write_err(err, sizeof(err), open_err[0] ? open_err : "failed to open libpam.so.0");
            ok = 0;
        } else {
            int32_t rc = artery_pam_authenticate(handle, service, user, pw ? pw : "", err, sizeof(err));
            ok = (rc == 0) ? 1 : 0;
        }
        if (pw) {
            artery_sys_zero(pw, strlen(pw));
            free(pw);
        }

        pthread_mutex_lock(&g_pam_async.mu);
        g_pam_async.res_gen = gen;
        g_pam_async.res_ok = ok;
        memcpy(g_pam_async.res_err, err, sizeof(g_pam_async.res_err));
        g_pam_async.has_result = 1;
        g_pam_async.busy = 0;
        pthread_mutex_unlock(&g_pam_async.mu);
    }
    return NULL;
}

int32_t artery_pam_async_submit(
    uint64_t generation,
    const char *service,
    const char *user,
    const char *password
) {
    if (!service || !user || !password) {
        return -EINVAL;
    }
    size_t service_len = strlen(service);
    size_t user_len = strlen(user);
    if (service_len >= sizeof(g_pam_async.job_service) ||
        user_len >= sizeof(g_pam_async.job_user)) {
        return -ENAMETOOLONG;
    }
    if (!pam_service_name_valid(service)) {
        return -EINVAL;
    }
    pthread_mutex_lock(&g_pam_async.mu);
    if (g_pam_async.busy || g_pam_async.has_job || g_pam_async.has_result) {
        pthread_mutex_unlock(&g_pam_async.mu);
        return 1;
    }
    if (!g_pam_async.started) {
        pthread_t tid;
        pthread_attr_t attr;
        pthread_attr_init(&attr);
        pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
        int trc = pthread_create(&tid, &attr, artery_pam_worker_main, NULL);
        pthread_attr_destroy(&attr);
        if (trc != 0) {
            pthread_mutex_unlock(&g_pam_async.mu);
            return -trc;
        }
        g_pam_async.started = 1;
    }
    size_t pw_len = strlen(password);
    char *pw_copy = (char *)malloc(pw_len + 1);
    if (!pw_copy) {
        pthread_mutex_unlock(&g_pam_async.mu);
        return -ENOMEM;
    }
    memcpy(pw_copy, password, pw_len + 1);
    g_pam_async.job_gen = generation;
    memcpy(g_pam_async.job_service, service, service_len + 1);
    memcpy(g_pam_async.job_user, user, user_len + 1);
    g_pam_async.job_password = pw_copy;
    g_pam_async.busy = 1;
    g_pam_async.has_job = 1;
    pthread_cond_signal(&g_pam_async.cv);
    pthread_mutex_unlock(&g_pam_async.mu);
    return 0;
}

int32_t artery_pam_async_poll(
    uint64_t *out_generation,
    int32_t *out_ok,
    char *err_buf,
    size_t err_cap
) {
    pthread_mutex_lock(&g_pam_async.mu);
    if (!g_pam_async.has_result) {
        pthread_mutex_unlock(&g_pam_async.mu);
        return 0;
    }
    if (out_generation) *out_generation = g_pam_async.res_gen;
    if (out_ok) *out_ok = g_pam_async.res_ok;
    write_err(err_buf, err_cap, g_pam_async.res_err);
    g_pam_async.has_result = 0;
    pthread_mutex_unlock(&g_pam_async.mu);
    return 1;
}

int32_t artery_pam_async_in_flight(void) {
    pthread_mutex_lock(&g_pam_async.mu);
    int32_t active = (g_pam_async.busy || g_pam_async.has_job || g_pam_async.has_result) ? 1 : 0;
    pthread_mutex_unlock(&g_pam_async.mu);
    return active;
}

/* ---- UNIX domain sockets & peer credentials ---- */

int32_t artery_sys_socketpair(int32_t *out_fds) {
    if (!out_fds) {
        return -EINVAL;
    }
    int sv[2] = {-1, -1};
    if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, sv) != 0) {
        return -errno;
    }
    out_fds[0] = (int32_t)sv[0];
    out_fds[1] = (int32_t)sv[1];
    return 0;
}

int32_t artery_sys_peercred(
    int32_t fd,
    int32_t *out_pid,
    uint32_t *out_uid,
    uint32_t *out_gid
) {
    struct ucred cred;
    socklen_t len = sizeof(cred);
    memset(&cred, 0, sizeof(cred));
    if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &len) != 0) {
        return -errno;
    }
    if (out_pid) {
        *out_pid = (int32_t)cred.pid;
    }
    if (out_uid) {
        *out_uid = (uint32_t)cred.uid;
    }
    if (out_gid) {
        *out_gid = (uint32_t)cred.gid;
    }
    return 0;
}

static int fill_sun_addr(struct sockaddr_un *addr, const char *path) {
    if (!path || !path[0]) {
        return -EINVAL;
    }
    size_t len = strlen(path);
    if (len >= sizeof(addr->sun_path)) {
        return -ENAMETOOLONG;
    }
    memset(addr, 0, sizeof(*addr));
    addr->sun_family = AF_UNIX;
    memcpy(addr->sun_path, path, len + 1);
    return 0;
}

static pthread_mutex_t g_unix_listen_mu = PTHREAD_MUTEX_INITIALIZER;

/* Create missing parent directories of path with mode 0700. Existing directories
 * are left untouched (never chmod system dirs such as /tmp or $XDG_RUNTIME_DIR). */
static int ensure_parent_dirs_0700(const char *path) {
    if (!path || !path[0]) {
        return -EINVAL;
    }
    const char *slash = strrchr(path, '/');
    if (!slash || slash == path) {
        return 0;
    }
    size_t dlen = (size_t)(slash - path);
    char *dir = (char *)malloc(dlen + 1);
    if (!dir) {
        return -ENOMEM;
    }
    memcpy(dir, path, dlen);
    dir[dlen] = '\0';
    for (size_t i = 1; i <= dlen; i++) {
        if (dir[i] == '/' || dir[i] == '\0') {
            char saved = dir[i];
            dir[i] = '\0';
            if (mkdir(dir, 0700) != 0 && errno != EEXIST) {
                int err = errno;
                free(dir);
                return -err;
            }
            struct stat st;
            if (stat(dir, &st) != 0 || !S_ISDIR(st.st_mode)) {
                free(dir);
                return -ENOTDIR;
            }
            /* The socket's immediate parent directory must not be world-writable
             * without the sticky bit: otherwise another user could unlink/replace
             * or pre-create the socket (sticky /tmp is safe against unlink). */
            if (i == dlen && (st.st_mode & S_IWOTH) != 0 && (st.st_mode & S_ISVTX) == 0) {
                free(dir);
                return -EACCES;
            }
            dir[i] = saved;
        }
    }
    free(dir);
    return 0;
}

/* Refuse to bind in a parent directory that is not a non-symlink directory owned
 * by our euid with exact 0700 permissions (e.g. /tmp 01777 or 0777 subdirs). */
static int verify_parent_dir_0700(const char *path) {
    if (!path || !path[0]) {
        return -EINVAL;
    }
    const char *slash = strrchr(path, '/');
    char *dir = NULL;
    if (!slash) {
        dir = (char *)malloc(2);
        if (!dir) {
            return -ENOMEM;
        }
        dir[0] = '.';
        dir[1] = '\0';
    } else if (slash == path) {
        dir = (char *)malloc(2);
        if (!dir) {
            return -ENOMEM;
        }
        dir[0] = '/';
        dir[1] = '\0';
    } else {
        size_t dlen = (size_t)(slash - path);
        dir = (char *)malloc(dlen + 1);
        if (!dir) {
            return -ENOMEM;
        }
        memcpy(dir, path, dlen);
        dir[dlen] = '\0';
    }
    struct stat st;
    int rc = 0;
    if (lstat(dir, &st) != 0) {
        rc = -errno;
    } else if (!S_ISDIR(st.st_mode) || S_ISLNK(st.st_mode) ||
               st.st_uid != geteuid() || (st.st_mode & 0777) != 0700) {
        rc = -EACCES;
    }
    free(dir);
    return rc;
}

int32_t artery_sys_unix_listen(const char *path, int32_t backlog, int32_t unlink_existing) {
    struct sockaddr_un addr;
    int rc = fill_sun_addr(&addr, path);
    if (rc < 0) {
        return rc;
    }
    rc = ensure_parent_dirs_0700(path);
    if (rc != 0) {
        return rc;
    }
    rc = verify_parent_dir_0700(path);
    if (rc != 0) {
        return rc;
    }
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (fd < 0) {
        return -errno;
    }
    /* Serialize unlink+bind+chmod without touching process-wide umask: mutating
     * umask would race with unrelated worker threads creating files. */
    pthread_mutex_lock(&g_unix_listen_mu);
    if (unlink_existing) {
        struct stat st;
        if (lstat(path, &st) == 0) {
            if (!S_ISSOCK(st.st_mode) || st.st_uid != geteuid()) {
                int err = S_ISSOCK(st.st_mode) ? -EPERM : -EEXIST;
                pthread_mutex_unlock(&g_unix_listen_mu);
                close(fd);
                return err;
            }
            if (unlink(path) != 0 && errno != ENOENT) {
                int err = errno;
                pthread_mutex_unlock(&g_unix_listen_mu);
                close(fd);
                return -err;
            }
        } else if (errno != ENOENT) {
            int err = errno;
            pthread_mutex_unlock(&g_unix_listen_mu);
            close(fd);
            return -err;
        }
    }
    if (bind(fd, (struct sockaddr *)&addr, (socklen_t)sizeof(addr)) != 0) {
        int bind_err = errno;
        pthread_mutex_unlock(&g_unix_listen_mu);
        close(fd);
        return -bind_err;
    }
    if (chmod(path, 0600) != 0) {
        int err = errno;
        unlink(path);
        pthread_mutex_unlock(&g_unix_listen_mu);
        close(fd);
        return -err;
    }
    struct stat st;
    if (stat(path, &st) != 0) {
        int err = errno;
        unlink(path);
        pthread_mutex_unlock(&g_unix_listen_mu);
        close(fd);
        return -err;
    }
    if (!S_ISSOCK(st.st_mode) || (st.st_mode & 0777) != 0600) {
        unlink(path);
        pthread_mutex_unlock(&g_unix_listen_mu);
        close(fd);
        return -EACCES;
    }
    if (listen(fd, backlog > 0 ? backlog : 64) != 0) {
        int err = errno;
        unlink(path);
        pthread_mutex_unlock(&g_unix_listen_mu);
        close(fd);
        return -err;
    }
    pthread_mutex_unlock(&g_unix_listen_mu);
    return (int32_t)fd;
}

int32_t artery_sys_unix_connect(const char *path, int32_t nonblock) {
    struct sockaddr_un addr;
    int rc = fill_sun_addr(&addr, path);
    if (rc < 0) {
        return rc;
    }
    int flags = SOCK_STREAM | SOCK_CLOEXEC | (nonblock ? SOCK_NONBLOCK : 0);
    int fd = socket(AF_UNIX, flags, 0);
    if (fd < 0) {
        return -errno;
    }
    while (connect(fd, (struct sockaddr *)&addr, (socklen_t)sizeof(addr)) != 0) {
        if (errno == EINTR) {
            continue;
        }
        if (nonblock && errno == EINPROGRESS) {
            return (int32_t)fd;
        }
        int err = errno;
        close(fd);
        return -err;
    }
    return (int32_t)fd;
}

int32_t artery_sys_unix_accept(int32_t listen_fd) {
    for (;;) {
        int fd = accept4(listen_fd, NULL, NULL, SOCK_CLOEXEC | SOCK_NONBLOCK);
        if (fd >= 0) {
            return (int32_t)fd;
        }
        if (errno == EINTR) {
            continue;
        }
        return -errno;
    }
}

int64_t artery_sys_fd_read(int32_t fd, uint8_t *buf, size_t cap) {
    if (!buf && cap > 0) {
        return -EINVAL;
    }
    for (;;) {
        ssize_t n = read(fd, buf, cap);
        if (n >= 0) {
            return (int64_t)n;
        }
        if (errno == EINTR) {
            continue;
        }
        return -(int64_t)errno;
    }
}

int64_t artery_sys_fd_write(int32_t fd, const uint8_t *buf, size_t len) {
    if (!buf && len > 0) {
        return -EINVAL;
    }
    for (;;) {
        ssize_t n = write(fd, buf, len);
        if (n >= 0) {
            return (int64_t)n;
        }
        if (errno == EINTR) {
            continue;
        }
        return -(int64_t)errno;
    }
}

int32_t artery_sys_fd_send_with_fd(int32_t sock_fd, const uint8_t *buf, size_t len, int32_t attach_fd) {
    if (sock_fd < 0 || (!buf && len > 0) || (attach_fd >= 0 && len == 0)) {
        return -EINVAL;
    }
    size_t off = 0;
    int sent_fd = 0;
    int eagain_retries = 0;
    while (off < len) {
        struct iovec iov;
        iov.iov_base = (void *)(buf + off);
        iov.iov_len = len - off;
        struct msghdr msg;
        memset(&msg, 0, sizeof(msg));
        msg.msg_iov = &iov;
        msg.msg_iovlen = 1;
        union {
            char buf[CMSG_SPACE(sizeof(int))];
            struct cmsghdr align;
        } u;
        if (attach_fd >= 0 && !sent_fd) {
            memset(&u, 0, sizeof(u));
            msg.msg_control = u.buf;
            msg.msg_controllen = sizeof(u.buf);
            struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg);
            cmsg->cmsg_level = SOL_SOCKET;
            cmsg->cmsg_type = SCM_RIGHTS;
            cmsg->cmsg_len = CMSG_LEN(sizeof(int));
            memcpy(CMSG_DATA(cmsg), &attach_fd, sizeof(int));
        }
        ssize_t n = sendmsg(sock_fd, &msg, MSG_NOSIGNAL);
        if (n < 0) {
            if (errno == EINTR) {
                continue;
            }
            if (errno == EAGAIN || errno == EWOULDBLOCK) {
                if (eagain_retries >= 20) {
                    // Once attach_fd or partial bytes are on the wire, returning
                    // -EAGAIN would let callers retry without resuming safely.
                    return (sent_fd || off > 0) ? -ETIMEDOUT : -EAGAIN;
                }
                struct pollfd pfd = { .fd = sock_fd, .events = POLLOUT, .revents = 0 };
                int prc = poll(&pfd, 1, 50);
                if (prc < 0) {
                    if (errno == EINTR) {
                        continue;
                    }
                    return -errno;
                }
                if (prc == 0 || !(pfd.revents & POLLOUT)) {
                    eagain_retries++;
                }
                continue;
            }
            return -errno;
        }
        if (n == 0) {
            return -EPIPE;
        }
        sent_fd = 1;
        eagain_retries = 0;
        off += (size_t)n;
    }
    return 0;
}

int64_t artery_sys_fd_recv_with_fds(
    int32_t sock_fd,
    uint8_t *buf,
    size_t cap,
    int32_t *out_fds,
    uint32_t max_fds,
    uint32_t *out_fd_count
) {
    if (out_fd_count) {
        *out_fd_count = 0u;
    }
    if (sock_fd < 0 || (!buf && cap > 0) || (!out_fds && max_fds > 0)) {
        return -EINVAL;
    }
    struct iovec iov;
    iov.iov_base = buf;
    iov.iov_len = cap;
    union {
        char buf[CMSG_SPACE(sizeof(int) * 16)];
        struct cmsghdr align;
    } u;
    memset(&u, 0, sizeof(u));
    struct msghdr msg;
    memset(&msg, 0, sizeof(msg));
    msg.msg_iov = &iov;
    msg.msg_iovlen = 1;
    msg.msg_control = u.buf;
    msg.msg_controllen = sizeof(u.buf);

    for (;;) {
        msg.msg_controllen = sizeof(u.buf);
        ssize_t n = recvmsg(sock_fd, &msg, MSG_CMSG_CLOEXEC);
        if (n < 0) {
            if (errno == EINTR) {
                continue;
            }
            return -(int64_t)errno;
        }
        if (msg.msg_flags & MSG_CTRUNC) {
            /* Ancillary data overflowed the control buffer: some fds were lost.
             * Close any fds that did arrive and fail explicitly rather than
             * returning a partial fd set. */
            for (struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg); cmsg != NULL; cmsg = CMSG_NXTHDR(&msg, cmsg)) {
                if (cmsg->cmsg_level == SOL_SOCKET && cmsg->cmsg_type == SCM_RIGHTS) {
                    size_t data_len = cmsg->cmsg_len > CMSG_LEN(0) ? (size_t)(cmsg->cmsg_len - CMSG_LEN(0)) : 0u;
                    size_t count = data_len / sizeof(int);
                    const int *fds = (const int *)CMSG_DATA(cmsg);
                    for (size_t i = 0; i < count; i++) {
                        if (fds[i] >= 0) {
                            close(fds[i]);
                        }
                    }
                }
            }
            if (out_fd_count) {
                *out_fd_count = 0u;
            }
            return -EOVERFLOW;
        }
        uint32_t nfds = 0u;
        for (struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg); cmsg != NULL; cmsg = CMSG_NXTHDR(&msg, cmsg)) {
            if (cmsg->cmsg_level == SOL_SOCKET && cmsg->cmsg_type == SCM_RIGHTS) {
                size_t data_len = cmsg->cmsg_len > CMSG_LEN(0) ? (size_t)(cmsg->cmsg_len - CMSG_LEN(0)) : 0u;
                size_t count = data_len / sizeof(int);
                const int *fds = (const int *)CMSG_DATA(cmsg);
                for (size_t i = 0; i < count; i++) {
                    if (out_fds && nfds < max_fds) {
                        out_fds[nfds++] = (int32_t)fds[i];
                    } else if (fds[i] >= 0) {
                        close(fds[i]);
                    }
                }
            }
        }
        if (out_fd_count) {
            *out_fd_count = nfds;
        }
        return (int64_t)n;
    }
}

int32_t artery_sys_fd_close(int32_t fd) {
    if (fd < 0) {
        return 0;
    }
    if (close(fd) != 0) {
        return -errno;
    }
    return 0;
}

int32_t artery_sys_fd_set_nonblock(int32_t fd, int32_t nonblock) {
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags < 0) {
        return -errno;
    }
    int next = nonblock ? (flags | O_NONBLOCK) : (flags & ~O_NONBLOCK);
    if (fcntl(fd, F_SETFL, next) != 0) {
        return -errno;
    }
    return 0;
}

int32_t artery_sys_fd_poll(int32_t fd, int32_t events, int32_t timeout_ms) {
    if (fd < 0) {
        return -EINVAL;
    }
    struct pollfd pfd;
    pfd.fd = fd;
    pfd.events = 0;
    pfd.revents = 0;
    if (events & 1) {
        pfd.events |= POLLIN;
    }
    if (events & 2) {
        pfd.events |= POLLOUT;
    }
    int rc = poll(&pfd, 1, timeout_ms);
    if (rc < 0) {
        if (errno == EINTR) {
            return -EINTR;
        }
        return -errno;
    }
    if (rc == 0) {
        return 0;
    }
    int32_t out = 0;
    if (pfd.revents & POLLIN) {
        out |= 1;
    }
    if (pfd.revents & POLLOUT) {
        out |= 2;
    }
    if (pfd.revents & (POLLERR | POLLHUP | POLLNVAL)) {
        out |= 4;
    }
    return out;
}

int32_t artery_sys_unlink(const char *path) {
    if (!path) {
        return -EINVAL;
    }
    if (unlink(path) != 0) {
        return -errno;
    }
    return 0;
}

int32_t artery_sys_validate_unix_socket(const char *path, uint32_t *out_uid, uint32_t *out_mode) {
    if (!path || !path[0]) {
        return -EINVAL;
    }
    struct stat st;
    if (lstat(path, &st) != 0) {
        return -errno;
    }
    uint32_t mode = (uint32_t)(st.st_mode & 0777);
    if (out_uid) {
        *out_uid = (uint32_t)st.st_uid;
    }
    if (out_mode) {
        *out_mode = mode;
    }
    if (S_ISLNK(st.st_mode)) {
        return 1;
    }
    if (!S_ISSOCK(st.st_mode)) {
        return 2;
    }
    if ((uint32_t)st.st_uid != (uint32_t)geteuid()) {
        return 3;
    }
    if (mode != 0600) {
        return 4;
    }
    return 0;
}

static int32_t read_canonical_link(const char *link_path, char *out_buf, size_t out_cap) {
    if (!out_buf || out_cap == 0) {
        return -EINVAL;
    }
    char raw[PATH_MAX];
    ssize_t n = readlink(link_path, raw, sizeof(raw) - 1);
    if (n < 0) {
        return -errno;
    }
    if ((size_t)n >= sizeof(raw) - 1) {
        return -ENAMETOOLONG;
    }
    raw[n] = '\0';
    static const char deleted_suffix[] = " (deleted)";
    const size_t suffix_len = sizeof(deleted_suffix) - 1;
    size_t raw_len = (size_t)n;
    if (raw_len >= suffix_len &&
        memcmp(raw + raw_len - suffix_len, deleted_suffix, suffix_len) == 0) {
        return -ENOENT;
    }
    char resolved[PATH_MAX];
    if (!realpath(raw, resolved)) {
        int err = errno;
        return -(err != 0 ? err : ENOENT);
    }
    size_t len = strlen(resolved);
    if (len >= out_cap) {
        return -ENAMETOOLONG;
    }
    memcpy(out_buf, resolved, len + 1);
    return (int32_t)len;
}

int32_t artery_sys_peer_exe(int32_t pid, char *out_buf, size_t out_cap) {
    if (pid <= 0) {
        return -EINVAL;
    }
    char link_path[64];
    snprintf(link_path, sizeof(link_path), "/proc/%d/exe", (int)pid);
    return read_canonical_link(link_path, out_buf, out_cap);
}

int32_t artery_sys_self_exe(char *out_buf, size_t out_cap) {
    return read_canonical_link("/proc/self/exe", out_buf, out_cap);
}

int32_t artery_sys_getppid(void) {
    return (int32_t)getppid();
}

static int read_proc_ppid_and_starttime(int32_t pid, int32_t *out_ppid, uint64_t *out_start) {
    if (pid <= 0 || !out_ppid || !out_start) {
        return -1;
    }
    char path[64];
    snprintf(path, sizeof(path), "/proc/%d/stat", (int)pid);
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) {
        return -1;
    }
    char buf[1024];
    ssize_t n = read(fd, buf, sizeof(buf) - 1);
    close(fd);
    if (n <= 0) {
        return -1;
    }
    buf[n] = '\0';
    /* comm is enclosed in parens and may contain spaces or ')'. Locate the last ") ". */
    const char *rparen = strrchr(buf, ')');
    if (!rparen || rparen[1] != ' ') {
        return -1;
    }
    const char *p = rparen + 2;
    /* Field 3: state. */
    while (*p == ' ') p++;
    if (!*p) return -1;
    while (*p && *p != ' ') p++;
    /* Field 4: ppid. */
    while (*p == ' ') p++;
    if (!*p) return -1;
    char *end = NULL;
    long ppid_val = strtol(p, &end, 10);
    if (end == p || ppid_val < 0 || ppid_val > INT32_MAX) {
        return -1;
    }
    p = end;
    /* Skip fields 5..21 to reach field 22 (starttime). */
    for (int f = 5; f <= 21; f++) {
        while (*p == ' ') p++;
        if (!*p) return -1;
        while (*p && *p != ' ') p++;
    }
    while (*p == ' ') p++;
    if (!*p) return -1;
    unsigned long long st_val = strtoull(p, &end, 10);
    if (end == p) {
        return -1;
    }
    *out_ppid = (int32_t)ppid_val;
    *out_start = (uint64_t)st_val;
    return 0;
}

int32_t artery_sys_pid_is_same_or_descendant(int32_t pid, int32_t ancestor_pid) {
    if (pid <= 0 || ancestor_pid <= 0) {
        return 0;
    }
    if (pid == ancestor_pid) {
        return 1;
    }
    int32_t cur = pid;
    int32_t cur_ppid = 0;
    uint64_t cur_start = 0;
    if (read_proc_ppid_and_starttime(cur, &cur_ppid, &cur_start) != 0) {
        return 0;
    }
    for (int depth = 0; depth < 16; depth++) {
        if (cur_ppid <= 1 || cur_ppid == cur) {
            return 0;
        }
        int32_t parent_ppid = 0;
        uint64_t parent_start = 0;
        if (read_proc_ppid_and_starttime(cur_ppid, &parent_ppid, &parent_start) != 0) {
            return 0;
        }
        /* Reject PID-reuse edge cases: a child cannot predate its parent. */
        if (cur_start < parent_start) {
            return 0;
        }
        if (cur_ppid == ancestor_pid) {
            return 1;
        }
        cur = cur_ppid;
        cur_ppid = parent_ppid;
        cur_start = parent_start;
    }
    return 0;
}

/* ---- inotify config/shell watcher ---- */

int32_t artery_sys_inotify_init(void) {
    int fd = inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
    if (fd < 0) {
        return -errno;
    }
    return (int32_t)fd;
}

int32_t artery_sys_inotify_add_watch(int32_t inotify_fd, const char *path) {
    if (inotify_fd < 0 || !path || !path[0]) {
        return -EINVAL;
    }
    uint32_t mask = IN_CLOSE_WRITE | IN_MOVED_TO | IN_CREATE | IN_DELETE | IN_ATTRIB | IN_MODIFY;
    int wd = inotify_add_watch(inotify_fd, path, mask);
    if (wd < 0) {
        return -errno;
    }
    return (int32_t)wd;
}

int32_t artery_sys_inotify_drain(int32_t inotify_fd) {
    if (inotify_fd < 0) {
        return -EINVAL;
    }
    char buf[4096] __attribute__((aligned(__alignof__(struct inotify_event))));
    int32_t count = 0;
    for (;;) {
        ssize_t n = read(inotify_fd, buf, sizeof(buf));
        if (n < 0) {
            if (errno == EAGAIN || errno == EWOULDBLOCK) {
                return count;
            }
            if (errno == EINTR) {
                continue;
            }
            return -errno;
        }
        if (n == 0) {
            return count;
        }
        size_t offset = 0;
        while (offset + sizeof(struct inotify_event) <= (size_t)n) {
            const struct inotify_event *ev = (const struct inotify_event *)(buf + offset);
            if ((size_t)ev->len > (size_t)n - offset - sizeof(struct inotify_event)) {
                break;
            }
            count += 1;
            offset += sizeof(struct inotify_event) + (size_t)ev->len;
        }
    }
}

int32_t artery_sys_inotify_drain_match(int32_t inotify_fd, const char *target_name) {
    if (inotify_fd < 0 || !target_name || !target_name[0]) {
        return -EINVAL;
    }
    char buf[8192] __attribute__((aligned(__alignof__(struct inotify_event))));
    int32_t matched = 0;
    for (;;) {
        ssize_t n = read(inotify_fd, buf, sizeof(buf));
        if (n < 0) {
            if (errno == EAGAIN || errno == EWOULDBLOCK) {
                return matched;
            }
            if (errno == EINTR) {
                continue;
            }
            return -errno;
        }
        if (n == 0) {
            return matched;
        }
        size_t offset = 0;
        while (offset + sizeof(struct inotify_event) <= (size_t)n) {
            const struct inotify_event *ev = (const struct inotify_event *)(buf + offset);
            if ((size_t)ev->len > (size_t)n - offset - sizeof(struct inotify_event)) {
                break;
            }
            if (ev->mask & IN_Q_OVERFLOW) {
                matched = 1;
            } else if (ev->len > 0) {
                uint32_t interesting = IN_CLOSE_WRITE | IN_MOVED_TO | IN_CREATE | IN_DELETE |
                                       IN_ATTRIB | IN_MODIFY | IN_DELETE_SELF | IN_MOVE_SELF;
                size_t tlen = strlen(target_name);
                if ((size_t)ev->len >= tlen + 1 && memcmp(ev->name, target_name, tlen) == 0 &&
                    ev->name[tlen] == '\0' && (ev->mask & interesting)) {
                    matched = 1;
                }
            }
            offset += sizeof(struct inotify_event) + (size_t)ev->len;
        }
    }
}

int32_t artery_sys_inotify_rm_watch(int32_t inotify_fd, int32_t wd) {
    if (inotify_fd < 0 || wd < 0) {
        return -EINVAL;
    }
    if (inotify_rm_watch(inotify_fd, wd) != 0) {
        return -errno;
    }
    return 0;
}

/* ---- Child process spawn & lifecycle ---- */

/* Explicit session environment overlay passed to child processes. Values are
 * applied by build_envp_overrides() in the parent before fork/exec/spawn; the
 * compositor process never mutates its own environ. */
typedef struct {
    const char *wayland_display;
    const char *ipc_socket;
    const char *xdg_current_desktop;
    const char *xdg_session_type;
    int32_t display_set;
    const char *display;
    const char *viewport_log;
} ArteryChildEnvView;

#define ARTERY_CHILD_ENV_WAYLAND_CAP 256u
#define ARTERY_CHILD_ENV_IPC_CAP 4096u
#define ARTERY_CHILD_ENV_XDG_CAP 128u
#define ARTERY_CHILD_ENV_DISPLAY_CAP 256u
#define ARTERY_CHILD_ENV_LOG_CAP 64u

typedef struct {
    int32_t display_set;
    char wayland_display[ARTERY_CHILD_ENV_WAYLAND_CAP];
    char ipc_socket[ARTERY_CHILD_ENV_IPC_CAP];
    char xdg_current_desktop[ARTERY_CHILD_ENV_XDG_CAP];
    char xdg_session_type[ARTERY_CHILD_ENV_XDG_CAP];
    char display[ARTERY_CHILD_ENV_DISPLAY_CAP];
    char viewport_log[ARTERY_CHILD_ENV_LOG_CAP];
} ArteryChildEnvBuf;

static void child_env_copy_field(char *dst, size_t cap, const char *src) {
    if (!dst || cap == 0) return;
    if (!src) {
        dst[0] = '\0';
        return;
    }
    snprintf(dst, cap, "%s", src);
}

static void child_env_buf_set(
    ArteryChildEnvBuf *b,
    const char *wayland_display,
    const char *ipc_socket,
    const char *xdg_current_desktop,
    const char *xdg_session_type,
    int32_t display_set,
    const char *display,
    const char *viewport_log
) {
    if (!b) return;
    child_env_copy_field(b->wayland_display, sizeof(b->wayland_display), wayland_display);
    child_env_copy_field(b->ipc_socket, sizeof(b->ipc_socket), ipc_socket);
    child_env_copy_field(b->xdg_current_desktop, sizeof(b->xdg_current_desktop), xdg_current_desktop);
    child_env_copy_field(b->xdg_session_type, sizeof(b->xdg_session_type), xdg_session_type);
    child_env_copy_field(b->display, sizeof(b->display), display);
    child_env_copy_field(b->viewport_log, sizeof(b->viewport_log), viewport_log);
    b->display_set = display_set ? 1 : 0;
}

static ArteryChildEnvView child_env_view_from_buf(const ArteryChildEnvBuf *b) {
    ArteryChildEnvView v;
    v.wayland_display = b ? b->wayland_display : NULL;
    v.ipc_socket = b ? b->ipc_socket : NULL;
    v.xdg_current_desktop = b ? b->xdg_current_desktop : NULL;
    v.xdg_session_type = b ? b->xdg_session_type : NULL;
    v.display_set = b ? b->display_set : 0;
    v.display = b ? b->display : NULL;
    v.viewport_log = b ? b->viewport_log : NULL;
    return v;
}

static size_t append_child_env_overrides(
    const char **keys,
    const char **vals,
    size_t n,
    size_t max,
    const ArteryChildEnvView *env,
    int include_artery_ipc_socket
) {
    if (!env) return n;
    if (n < max && env->wayland_display && env->wayland_display[0]) {
        keys[n] = "WAYLAND_DISPLAY"; vals[n++] = env->wayland_display;
    }
    if (env->ipc_socket && env->ipc_socket[0]) {
        if (n < max) { keys[n] = "ARTERY_SOCKET"; vals[n++] = env->ipc_socket; }
        if (n < max) { keys[n] = "VIEWPORT_SOCKET"; vals[n++] = env->ipc_socket; }
        if (n < max) { keys[n] = "VIEWPORT_IPC_SOCKET"; vals[n++] = env->ipc_socket; }
        if (include_artery_ipc_socket && n < max) {
            keys[n] = "ARTERY_IPC_SOCKET"; vals[n++] = env->ipc_socket;
        }
    }
    if (n < max && env->xdg_current_desktop && env->xdg_current_desktop[0]) {
        keys[n] = "XDG_CURRENT_DESKTOP"; vals[n++] = env->xdg_current_desktop;
    }
    if (n < max && env->xdg_session_type && env->xdg_session_type[0]) {
        keys[n] = "XDG_SESSION_TYPE"; vals[n++] = env->xdg_session_type;
    }
    if (env->display_set && env->display && n < max) {
        keys[n] = "DISPLAY"; vals[n++] = env->display;
    }
    if (n < max && env->viewport_log && env->viewport_log[0]) {
        keys[n] = "VIEWPORT_LOG"; vals[n++] = env->viewport_log;
    }
    return n;
}

/* Build a heap-allocated environment vector with key=value overrides applied in
 * the parent, so the post-fork child never calls setenv()/snprintf().
 * Returns NULL on allocation failure. Caller must free via free_owned_envp(). */
static char **build_envp_overrides(
    const char *const *base_envp,
    const char *const *keys,
    const char *const *vals,
    size_t n_overrides
) {
    const char *const *base = base_envp ? base_envp : (const char *const *)environ;
    size_t base_count = 0;
    if (base) {
        while (base[base_count]) base_count++;
    }
    char **out = (char **)calloc(base_count + n_overrides + 1, sizeof(char *));
    if (!out) {
        errno = ENOMEM;
        return NULL;
    }
    size_t count = 0;
    for (size_t i = 0; i < base_count; i++) {
        const char *entry = base[i];
        if (!entry) continue;
        const char *eq = strchr(entry, '=');
        size_t key_len = eq ? (size_t)(eq - entry) : strlen(entry);
        int overridden = 0;
        for (size_t j = 0; j < n_overrides; j++) {
            if (!keys[j] || !keys[j][0] || !vals[j]) continue;
            size_t kl = strlen(keys[j]);
            if (kl == key_len && strncmp(entry, keys[j], kl) == 0) {
                overridden = 1;
                break;
            }
        }
        if (!overridden) {
            char *copy = strdup(entry);
            if (!copy) {
                errno = ENOMEM;
                for (size_t k = 0; k < count; k++) free(out[k]);
                free(out);
                return NULL;
            }
            out[count++] = copy;
        }
    }
    for (size_t j = 0; j < n_overrides; j++) {
        if (!keys[j] || !keys[j][0] || !vals[j]) continue;
        size_t kl = strlen(keys[j]);
        size_t vl = strlen(vals[j]);
        char *kv = (char *)malloc(kl + 1 + vl + 1);
        if (!kv) {
            errno = ENOMEM;
            for (size_t k = 0; k < count; k++) free(out[k]);
            free(out);
            return NULL;
        }
        memcpy(kv, keys[j], kl);
        kv[kl] = '=';
        memcpy(kv + kl + 1, vals[j], vl + 1);
        out[count++] = kv;
    }
    out[count] = NULL;
    return out;
}

static void free_owned_envp(char **envp) {
    if (!envp) return;
    for (size_t i = 0; envp[i]; i++) free(envp[i]);
    free(envp);
}

int32_t artery_sys_spawn_child(
    const char *exec_path,
    const char *const *argv,
    const char *const *envp,
    int32_t inherit_fd_src,
    const char *inherit_env_key,
    int32_t *out_pid
) {
    if (!exec_path || !argv || !out_pid) {
        return -EINVAL;
    }
    int dup_fd = -1;
    if (inherit_fd_src >= 0) {
        /* Clear CLOEXEC on a duplicate only inside child below. */
        dup_fd = fcntl(inherit_fd_src, F_DUPFD_CLOEXEC, 3);
        if (dup_fd < 0) {
            return -errno;
        }
    }

    char fd_str[32];
    fd_str[0] = '\0';
    const char *keys[1] = { NULL };
    const char *vals[1] = { NULL };
    size_t n_over = 0;
    if (dup_fd >= 0 && inherit_env_key && inherit_env_key[0]) {
        snprintf(fd_str, sizeof(fd_str), "%d", dup_fd);
        keys[0] = inherit_env_key;
        vals[0] = fd_str;
        n_over = 1;
    }
    char **child_envp = NULL;
    if (n_over > 0) {
        child_envp = build_envp_overrides(envp, keys, vals, n_over);
        if (!child_envp) {
            int err = errno ? errno : ENOMEM;
            close(dup_fd);
            return -err;
        }
    }

    pid_t pid = fork();
    if (pid < 0) {
        int err = errno;
        if (child_envp) free_owned_envp(child_envp);
        if (dup_fd >= 0) {
            close(dup_fd);
        }
        return -err;
    }

    if (pid == 0) {
        sigset_t empty_mask;
        sigemptyset(&empty_mask);
        sigprocmask(SIG_SETMASK, &empty_mask, NULL);
        signal(SIGPIPE, SIG_DFL);
        /* Child process: unblock inherited socket fd and publish its number. */
        if (dup_fd >= 0) {
            int fl = fcntl(dup_fd, F_GETFD, 0);
            if (fl >= 0) {
                fcntl(dup_fd, F_SETFD, fl & ~FD_CLOEXEC);
            }
        }
        if (child_envp) {
            if (envp) {
                execve(exec_path, (char *const *)argv, child_envp);
            } else {
                execvpe(exec_path, (char *const *)argv, child_envp);
            }
        } else if (envp) {
            execve(exec_path, (char *const *)argv, (char *const *)envp);
        } else {
            execvp(exec_path, (char *const *)argv);
        }
        _exit(127);
    }

    if (child_envp) free_owned_envp(child_envp);
    if (dup_fd >= 0) {
        close(dup_fd);
    }
    *out_pid = (int32_t)pid;
    return 0;
}

int32_t artery_sys_try_wait(int32_t pid, int32_t *out_status) {
    if (pid <= 0) {
        return -EINVAL;
    }
    int status = 0;
    pid_t rc = waitpid((pid_t)pid, &status, WNOHANG);
    if (rc < 0) {
        return -errno;
    }
    if (rc == 0) {
        return 0;
    }
    if (WIFEXITED(status)) {
        if (out_status) {
            *out_status = (int32_t)WEXITSTATUS(status);
        }
        return 1;
    }
    if (WIFSIGNALED(status)) {
        if (out_status) {
            *out_status = (int32_t)WTERMSIG(status);
        }
        return 2;
    }
    return 0;
}

int32_t artery_sys_kill(int32_t pid, int32_t sig) {
    if (pid <= 0) {
        return -EINVAL;
    }
    if (kill((pid_t)pid, (int)sig) != 0) {
        return -errno;
    }
    return 0;
}

void artery_sys_zero(void *ptr, size_t len) {
    if (!ptr || len == 0) {
        return;
    }
    volatile unsigned char *p = (volatile unsigned char *)ptr;
    while (len-- > 0) {
        *p++ = 0;
    }
}

void artery_sys_sleep_ms(uint32_t duration_ms) {
    struct timespec req;
    req.tv_sec = (time_t)(duration_ms / 1000U);
    req.tv_nsec = (long)((duration_ms % 1000U) * 1000000UL);
    struct timespec rem;
    while (nanosleep(&req, &rem) != 0 && errno == EINTR) {
        req = rem;
    }
}

void artery_sys_flush_stdio(void) {
    fflush(stdout);
    fflush(stderr);
}

int32_t artery_sys_is_debug_build(void) {
#if defined(ARTERY_DEBUG) && !defined(ARTERY_RELEASE)
    return 1;
#else
    return 0;
#endif
}

int32_t artery_sys_realpath(const char *path, char *out_buf, size_t out_cap) {
    if (!path || !path[0] || !out_buf || out_cap == 0) {
        return -EINVAL;
    }
    char resolved[PATH_MAX];
    const char *r = realpath(path, resolved);
    if (!r) {
        return -errno;
    }
    size_t len = strlen(r);
    if (len >= out_cap) {
        return -ENAMETOOLONG;
    }
    memcpy(out_buf, r, len + 1);
    return (int32_t)len;
}

int32_t artery_sys_spawn_shell(
    const char *exec_path,
    const char *wayland_display,
    const char *ipc_socket,
    const char *shell_url,
    const char *runtime_dir,
    const char *xdg_current_desktop,
    const char *xdg_session_type,
    int32_t display_set,
    const char *display,
    const char *viewport_log,
    int32_t wayland_fd_src,
    int32_t *out_pid
) {
    if (!exec_path || !exec_path[0] || !out_pid) {
        return -EINVAL;
    }
    int dup_fd = -1;
    if (wayland_fd_src >= 0) {
        dup_fd = fcntl(wayland_fd_src, F_DUPFD_CLOEXEC, 3);
        if (dup_fd < 0) {
            return -errno;
        }
    }

    char fd_str[32];
    fd_str[0] = '\0';
    ArteryChildEnvView env = {
        wayland_display, ipc_socket, xdg_current_desktop, xdg_session_type,
        display_set, display, viewport_log
    };
    const char *keys[16] = { 0 };
    const char *vals[16] = { 0 };
    size_t n = append_child_env_overrides(keys, vals, 0, 16, &env, 1);
    if (n < 16 && runtime_dir && runtime_dir[0]) {
        keys[n] = "XDG_RUNTIME_DIR"; vals[n++] = runtime_dir;
    }
    if (n < 16 && shell_url && shell_url[0]) {
        keys[n] = "VIEWPORT_SHELL_URL"; vals[n++] = shell_url;
    }
    if (n < 16) {
        keys[n] = "GDK_BACKEND"; vals[n++] = "wayland";
    }
    if (dup_fd >= 0 && n < 16) {
        snprintf(fd_str, sizeof(fd_str), "%d", dup_fd);
        keys[n] = "WAYLAND_SOCKET"; vals[n++] = fd_str;
    }

    char **child_envp = build_envp_overrides(NULL, keys, vals, n);
    if (!child_envp) {
        int err = errno ? errno : ENOMEM;
        if (dup_fd >= 0) close(dup_fd);
        return -err;
    }

    pid_t pid = fork();
    if (pid < 0) {
        int err = errno;
        free_owned_envp(child_envp);
        if (dup_fd >= 0) {
            close(dup_fd);
        }
        return -err;
    }
    if (pid == 0) {
        sigset_t empty_mask;
        sigemptyset(&empty_mask);
        sigprocmask(SIG_SETMASK, &empty_mask, NULL);
        signal(SIGPIPE, SIG_DFL);
        if (dup_fd >= 0) {
            int fl = fcntl(dup_fd, F_GETFD, 0);
            if (fl >= 0) {
                fcntl(dup_fd, F_SETFD, fl & ~FD_CLOEXEC);
            }
        }
        char *argv[] = { (char *)exec_path, NULL };
        execvpe(exec_path, argv, child_envp);
        _exit(127);
    }
    free_owned_envp(child_envp);
    if (dup_fd >= 0) {
        close(dup_fd);
    }
    *out_pid = (int32_t)pid;
    return 0;
}

int32_t artery_sys_create_keymap_fd(const char *keymap_data, size_t len) {
    if (!keymap_data || len == 0) {
        return -EINVAL;
    }
    int fd = memfd_create("artery-keymap", MFD_CLOEXEC | MFD_ALLOW_SEALING);
    if (fd < 0) {
        return -errno;
    }
    size_t off = 0;
    while (off < len) {
        ssize_t n = write(fd, keymap_data + off, len - off);
        if (n < 0) {
            if (errno == EINTR) continue;
            int err = errno;
            close(fd);
            return -err;
        }
        off += (size_t)n;
    }
    if (fcntl(fd, F_ADD_SEALS, F_SEAL_GROW | F_SEAL_SHRINK | F_SEAL_WRITE | F_SEAL_SEAL) != 0) {
        int err = errno;
        close(fd);
        return -err;
    }
    lseek(fd, 0, SEEK_SET);
    return (int32_t)fd;
}

void artery_sys_eprint_raw(const char *msg, size_t len) {
    if (!msg || len == 0) return;
    fwrite(msg, 1, len, stderr);
    fflush(stderr);
}

int32_t artery_sys_pipe(int32_t *out_fds) {
    if (!out_fds) return -EINVAL;
    int fds[2] = { -1, -1 };
    if (pipe2(fds, O_CLOEXEC | O_NONBLOCK) != 0) {
        return -errno;
    }
    out_fds[0] = (int32_t)fds[0];
    out_fds[1] = (int32_t)fds[1];
    return 0;
}

static void close_non_stdio_fds_child(void) {
#if defined(SYS_close_range)
    if (syscall(SYS_close_range, 3UL, ~0UL, 0UL) == 0) {
        return;
    }
#endif
    DIR *dir = opendir("/proc/self/fd");
    if (dir) {
        int dfd = dirfd(dir);
        struct dirent *ent;
        while ((ent = readdir(dir)) != NULL) {
            if (ent->d_name[0] == '.') {
                continue;
            }
            char *end = NULL;
            long fd = strtol(ent->d_name, &end, 10);
            if (!end || *end != '\0') {
                continue;
            }
            if (fd >= 3 && fd != (long)dfd) {
                close((int)fd);
            }
        }
        closedir(dir);
        return;
    }
    long maxfd = sysconf(_SC_OPEN_MAX);
    if (maxfd < 3 || maxfd > 1048576) {
        maxfd = 1048576;
    }
    for (long fd = 3; fd < maxfd; fd++) {
        close((int)fd);
    }
}

int32_t artery_sys_spawn_sh(
    const char *cmd,
    const char *wayland_display,
    const char *ipc_socket,
    const char *xdg_current_desktop,
    const char *xdg_session_type,
    int32_t display_set,
    const char *display,
    const char *viewport_log,
    int32_t *out_pid
) {
    if (!cmd || !cmd[0] || !out_pid) return -EINVAL;
    ArteryChildEnvView env = {
        wayland_display, ipc_socket, xdg_current_desktop, xdg_session_type,
        display_set, display, viewport_log
    };
    const char *keys[12] = { 0 };
    const char *vals[12] = { 0 };
    size_t n = append_child_env_overrides(keys, vals, 0, 12, &env, 0);
    char **child_envp = build_envp_overrides(NULL, keys, vals, n);
    if (!child_envp) {
        return -(errno ? errno : ENOMEM);
    }
    pid_t pid = fork();
    if (pid < 0) {
        int err = errno;
        free_owned_envp(child_envp);
        return -err;
    }
    if (pid == 0) {
        sigset_t empty_mask;
        sigemptyset(&empty_mask);
        sigprocmask(SIG_SETMASK, &empty_mask, NULL);
        signal(SIGPIPE, SIG_DFL);
        close_non_stdio_fds_child();
        char *argv[] = { (char *)"sh", (char *)"-c", (char *)cmd, NULL };
        execve("/bin/sh", argv, child_envp);
        execvpe("sh", argv, child_envp);
        _exit(127);
    }
    free_owned_envp(child_envp);
    *out_pid = (int32_t)pid;
    return 0;
}

int32_t artery_sys_fd_write_all(int32_t fd, const uint8_t *buf, size_t len) {
    if (fd < 0) return -EINVAL;
    if (!buf && len > 0) return -EINVAL;
    if (len == 0) return 0;
    size_t off = 0;
    int retries = 0;
    while (off < len) {
        ssize_t n = write(fd, buf + off, len - off);
        if (n > 0) {
            off += (size_t)n;
            retries = 0;
            continue;
        }
        if (n < 0 && errno == EINTR) {
            continue;
        }
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK) && retries < 20) {
            struct pollfd pfd = { .fd = fd, .events = POLLOUT, .revents = 0 };
            int prc = poll(&pfd, 1, 50);
            if (prc < 0) {
                if (errno == EINTR) continue;
                return -errno;
            }
            if (prc > 0 && (pfd.revents & POLLNVAL)) {
                return -EBADF;
            }
            if (prc > 0 && (pfd.revents & (POLLERR | POLLHUP))) {
                return -EPIPE;
            }
            retries++;
            continue;
        }
        return n < 0 ? -errno : -EIO;
    }
    return 0;
}

int32_t artery_sys_file_exists(const char *path) {
    if (!path || !path[0]) return 0;
    struct stat st;
    return stat(path, &st) == 0 ? 1 : 0;
}

int64_t artery_sys_read_file_bounded(const char *path, uint8_t *buf, size_t cap) {
    if (!path || !path[0]) return -EINVAL;
    if (!buf && cap > 0) return -EINVAL;
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return -errno;
    size_t total = 0;
    for (;;) {
        if (total == cap) {
            uint8_t extra = 0;
            ssize_t extra_n = read(fd, &extra, 1);
            if (extra_n > 0) {
                close(fd);
                return -EFBIG;
            }
            if (extra_n < 0 && errno == EINTR) continue;
            if (extra_n < 0) {
                int32_t err = errno;
                close(fd);
                return -err;
            }
            break;
        }
        ssize_t n = read(fd, buf + total, cap - total);
        if (n < 0) {
            if (errno == EINTR) continue;
            int32_t err = errno;
            close(fd);
            return -err;
        }
        if (n == 0) break;
        total += (size_t)n;
    }
    close(fd);
    return (int64_t)total;
}

int32_t artery_sys_write_file(const char *path, const uint8_t *buf, size_t len) {
    if (!path || !path[0]) return -EINVAL;
    if (!buf && len > 0) return -EINVAL;

    struct stat st;
    if (lstat(path, &st) == 0) {
        if (S_ISLNK(st.st_mode)) return -ELOOP;
    } else if (errno != ENOENT) {
        return -errno;
    }

    size_t plen = strlen(path);
    size_t tmp_cap = plen + 64;
    char *tmp = (char *)malloc(tmp_cap);
    if (!tmp) return -ENOMEM;

    int fd = -1;
    for (unsigned int attempt = 0; attempt < 128; attempt++) {
        snprintf(tmp, tmp_cap, "%s.tmp.%ld.%u", path, (long)getpid(), attempt);
        fd = open(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
        if (fd >= 0) break;
        if (errno != EEXIST) {
            int err = errno;
            free(tmp);
            return -err;
        }
    }
    if (fd < 0) {
        free(tmp);
        return -EEXIST;
    }

    int err = 0;
    if (fchmod(fd, 0600) != 0) {
        err = errno;
    }
    size_t off = 0;
    while (!err && off < len) {
        ssize_t n = write(fd, buf + off, len - off);
        if (n < 0) {
            if (errno == EINTR) continue;
            err = errno;
            break;
        }
        if (n == 0) {
            err = EIO;
            break;
        }
        off += (size_t)n;
    }
    if (!err && fsync(fd) != 0) {
        err = errno;
    }
    if (close(fd) != 0 && !err) {
        err = errno;
    }
    if (err != 0) {
        unlink(tmp);
        free(tmp);
        return -err;
    }
    if (rename(tmp, path) != 0) {
        err = errno;
        unlink(tmp);
        free(tmp);
        return -err;
    }
    free(tmp);
    return 0;
}

/* Ensure path is a non-symlink directory owned by getuid() with exact mode 0700.
 * Creates it with 0700 if missing; refuses pre-existing symlinks, non-directories,
 * wrong owners, or group/world permissions. Returns 0 or negative errno. */
int32_t artery_sys_ensure_private_dir_0700(const char *path) {
    if (!path || !path[0]) return -EINVAL;
    int created = 0;
    if (mkdir(path, 0700) != 0) {
        if (errno != EEXIST) return -errno;
    } else {
        created = 1;
    }
    if (created && chmod(path, 0700) != 0) return -errno;
    int fd = open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) return -errno;
    struct stat st;
    int32_t rc = 0;
    if (fstat(fd, &st) != 0) {
        rc = -errno;
    } else if (!S_ISDIR(st.st_mode) || st.st_uid != getuid()) {
        rc = -EPERM;
    } else if ((st.st_mode & 07777) != 0700) {
        rc = -EPERM;
    }
    if (close(fd) != 0 && rc == 0) rc = -errno;
    return rc;
}

/* Write a brand-new file exclusively with O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC
 * mode 0600. Never follows symlinks or overwrites an existing path; on any write/fsync/close
 * error unlinks the partial file. Returns 0 or negative errno. */
int32_t artery_sys_write_file_exclusive(const char *path, const uint8_t *buf, size_t len) {
    if (!path || !path[0] || (!buf && len > 0)) return -EINVAL;
    int fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
    if (fd < 0) return -errno;
    size_t off = 0;
    int32_t rc = 0;
    while (off < len) {
        ssize_t n = write(fd, buf + off, len - off);
        if (n < 0) {
            if (errno == EINTR) continue;
            rc = -errno;
            break;
        }
        if (n == 0) {
            rc = -EIO;
            break;
        }
        off += (size_t)n;
    }
    if (rc == 0 && fchmod(fd, 0600) != 0) rc = -errno;
    if (rc == 0 && fsync(fd) != 0) rc = -errno;
    if (close(fd) != 0 && rc == 0) rc = -errno;
    if (rc != 0) (void)unlink(path);
    return rc;
}

/* Fill out_buf with cryptographically secure random bytes from getrandom(2),
 * falling back to /dev/urandom when getrandom is unavailable or fails.
 * Returns 0 only when every byte was filled, or -errno. */
int32_t artery_sys_random_bytes(uint8_t *out_buf, size_t len) {
    if (len == 0) return 0;
    if (!out_buf) return -EINVAL;
    size_t off = 0;
    while (off < len) {
        ssize_t n = getrandom(out_buf + off, len - off, 0);
        if (n > 0) {
            off += (size_t)n;
            continue;
        }
        if (n < 0 && errno == EINTR) continue;
        break;
    }
    if (off == len) return 0;
    int fd = open("/dev/urandom", O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    if (fd < 0) return -errno;
    while (off < len) {
        ssize_t n = read(fd, out_buf + off, len - off);
        if (n > 0) {
            off += (size_t)n;
            continue;
        }
        if (n < 0 && errno == EINTR) continue;
        int err = n < 0 ? errno : EIO;
        (void)close(fd);
        return -err;
    }
    (void)close(fd);
    return 0;
}

/* Atomically persist buf to path as a private 0600 file.
 * Writes a same-directory temp file opened O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC
 * mode 0600, fsyncs it, then rename(2)s over path. On any failure the temp file
 * is unlinked and the pre-existing path (if any) is left untouched.
 * Returns 0 on success or -errno. */
int32_t artery_sys_write_private_file(const char *path, const uint8_t *buf, size_t len) {
    if (!path || !path[0]) return -EINVAL;
    if (!buf && len > 0) return -EINVAL;
    size_t path_len = strlen(path);
    if (path[path_len - 1u] == '/') return -EISDIR;
    if (path_len + 48u >= PATH_MAX) return -ENAMETOOLONG;

    char tmp[PATH_MAX];
    int fd = -1;
    for (int attempt = 0; attempt < 16; attempt++) {
        uint8_t rnd[8];
        int32_t rrc = artery_sys_random_bytes(rnd, sizeof(rnd));
        if (rrc != 0) return rrc;
        int n = snprintf(
            tmp,
            sizeof(tmp),
            "%s.tmp-%ld-%02x%02x%02x%02x%02x%02x%02x%02x",
            path,
            (long)getpid(),
            rnd[0], rnd[1], rnd[2], rnd[3], rnd[4], rnd[5], rnd[6], rnd[7]
        );
        if (n < 0 || (size_t)n >= sizeof(tmp)) return -ENAMETOOLONG;
        fd = open(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
        if (fd >= 0) break;
        if (errno != EEXIST) return -errno;
    }
    if (fd < 0) return -EEXIST;

    int err = 0;
    if (fchmod(fd, 0600) != 0) {
        err = errno;
        goto fail;
    }
    size_t off = 0;
    while (off < len) {
        ssize_t n = write(fd, buf + off, len - off);
        if (n > 0) {
            off += (size_t)n;
            continue;
        }
        if (n < 0 && errno == EINTR) continue;
        err = n < 0 ? errno : EIO;
        goto fail;
    }
    if (fsync(fd) != 0) {
        err = errno;
        goto fail;
    }
    {
        int cerr = 0;
        if (close(fd) != 0) cerr = errno;
        fd = -1;
        if (cerr != 0) {
            err = cerr;
            goto fail;
        }
    }
    if (rename(tmp, path) != 0) {
        err = errno;
        (void)unlink(tmp);
        return -err;
    }
    /* Best-effort parent directory fsync so the rename survives power loss. */
    char dir[PATH_MAX];
    const char *slash = strrchr(path, '/');
    if (!slash) {
        dir[0] = '.';
        dir[1] = '\0';
    } else if (slash == path) {
        dir[0] = '/';
        dir[1] = '\0';
    } else {
        size_t dlen = (size_t)(slash - path);
        memcpy(dir, path, dlen);
        dir[dlen] = '\0';
    }
    int dfd = open(dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (dfd >= 0) {
        (void)fsync(dfd);
        (void)close(dfd);
    }
    return 0;

fail:
    if (fd >= 0) (void)close(fd);
    (void)unlink(tmp);
    return -err;
}

void artery_sys_blit_surface_alpha(
    uint8_t *dst,
    size_t dst_len,
    int32_t fw,
    int32_t fh,
    const uint8_t *src,
    size_t src_len,
    int32_t sw,
    int32_t sh,
    uint32_t stride,
    uint32_t fmt,
    int32_t dst_x,
    int32_t dst_y,
    int32_t src_x,
    int32_t src_y,
    uint8_t alpha
) {
    if (!dst || !src || fw <= 0 || fh <= 0 || sw <= 0 || sh <= 0 || alpha == 0u) return;
    if ((uint64_t)stride < (uint64_t)(uint32_t)sw * 4u) return;
    int opaque = (fmt == 1u);
    uint32_t ga = (uint32_t)alpha;
    int64_t y0_64 = dst_y < 0 ? -(int64_t)dst_y : 0;
    int64_t y1_64 = sh;
    if ((int64_t)dst_y + y1_64 > (int64_t)fh) y1_64 = (int64_t)fh - (int64_t)dst_y;
    int64_t x0_64 = dst_x < 0 ? -(int64_t)dst_x : 0;
    int64_t x1_64 = sw;
    if ((int64_t)dst_x + x1_64 > (int64_t)fw) x1_64 = (int64_t)fw - (int64_t)dst_x;
    if (x0_64 >= x1_64 || y0_64 >= y1_64) return;
    int32_t y0 = (int32_t)y0_64;
    int32_t y1 = (int32_t)y1_64;
    int32_t x0 = (int32_t)x0_64;
    int32_t x1 = (int32_t)x1_64;
    uint64_t count = (uint64_t)(x1 - x0);
    uint64_t nbytes64 = count * 4u;
    if ((uint64_t)stride < nbytes64) return;
    int64_t dx_base = (int64_t)dst_x + (int64_t)x0;
    if (dx_base < 0) return;
    uint64_t dcol_bytes = (uint64_t)dx_base * 4u;

    for (int32_t row = y0; row < y1; row++) {
        int64_t ry = (int64_t)src_y + (int64_t)row;
        if (ry < 0 || ry >= (int64_t)sh) continue;
        int64_t sx = (int64_t)src_x + (int64_t)x0;
        if (sx < 0) continue;
        int64_t dy = (int64_t)dst_y + (int64_t)row;
        if (dy < 0 || dy >= (int64_t)fh) continue;
        uint64_t srow64 = (uint64_t)ry * (uint64_t)stride + (uint64_t)sx * 4u;
        uint64_t drow64 = (uint64_t)dy * (uint64_t)fw * 4u + dcol_bytes;
        if (srow64 > (uint64_t)src_len || drow64 > (uint64_t)dst_len) continue;
        if (nbytes64 > (uint64_t)src_len - srow64 || nbytes64 > (uint64_t)dst_len - drow64) continue;
        size_t srow = (size_t)srow64;
        size_t drow = (size_t)drow64;
        size_t count_sz = (size_t)count;
        if (opaque && ga == 255u) {
            memcpy(dst + drow, src + srow, count_sz * 4u);
        } else if (opaque) {
            const uint8_t *sp = src + srow;
            uint8_t *dp = dst + drow;
            uint32_t inv = 255u - ga;
            for (size_t i = 0; i < count_sz; i++) {
                uint32_t b = (sp[i * 4u + 0u] * ga + dp[i * 4u + 0u] * inv) / 255u;
                uint32_t g = (sp[i * 4u + 1u] * ga + dp[i * 4u + 1u] * inv) / 255u;
                uint32_t r = (sp[i * 4u + 2u] * ga + dp[i * 4u + 2u] * inv) / 255u;
                dp[i * 4u + 0u] = b > 255u ? 255u : (uint8_t)b;
                dp[i * 4u + 1u] = g > 255u ? 255u : (uint8_t)g;
                dp[i * 4u + 2u] = r > 255u ? 255u : (uint8_t)r;
                dp[i * 4u + 3u] = 0xffu;
            }
        } else if (ga == 255u) {
            const uint8_t *sp = src + srow;
            uint8_t *dp = dst + drow;
            for (size_t i = 0; i < count_sz; i++) {
                uint32_t sa = sp[i * 4u + 3u];
                if (sa == 255u) {
                    dp[i * 4u + 0u] = sp[i * 4u + 0u];
                    dp[i * 4u + 1u] = sp[i * 4u + 1u];
                    dp[i * 4u + 2u] = sp[i * 4u + 2u];
                    dp[i * 4u + 3u] = 0xffu;
                } else if (sa > 0u) {
                    uint32_t inv = 255u - sa;
                    uint32_t b = sp[i * 4u + 0u] + (dp[i * 4u + 0u] * inv) / 255u;
                    uint32_t g = sp[i * 4u + 1u] + (dp[i * 4u + 1u] * inv) / 255u;
                    uint32_t r = sp[i * 4u + 2u] + (dp[i * 4u + 2u] * inv) / 255u;
                    dp[i * 4u + 0u] = b > 255u ? 255u : (uint8_t)b;
                    dp[i * 4u + 1u] = g > 255u ? 255u : (uint8_t)g;
                    dp[i * 4u + 2u] = r > 255u ? 255u : (uint8_t)r;
                    dp[i * 4u + 3u] = 0xffu;
                }
            }
        } else {
            const uint8_t *sp = src + srow;
            uint8_t *dp = dst + drow;
            for (size_t i = 0; i < count_sz; i++) {
                uint32_t sp_a = sp[i * 4u + 3u];
                if (sp_a > 0u) {
                    uint32_t sa = (sp_a * ga) / 255u;
                    uint32_t inv = 255u - sa;
                    uint32_t b = (sp[i * 4u + 0u] * ga + dp[i * 4u + 0u] * inv) / 255u;
                    uint32_t g = (sp[i * 4u + 1u] * ga + dp[i * 4u + 1u] * inv) / 255u;
                    uint32_t r = (sp[i * 4u + 2u] * ga + dp[i * 4u + 2u] * inv) / 255u;
                    dp[i * 4u + 0u] = b > 255u ? 255u : (uint8_t)b;
                    dp[i * 4u + 1u] = g > 255u ? 255u : (uint8_t)g;
                    dp[i * 4u + 2u] = r > 255u ? 255u : (uint8_t)r;
                    dp[i * 4u + 3u] = 0xffu;
                }
            }
        }
    }
}

void artery_sys_blit_surface(
    uint8_t *dst,
    size_t dst_len,
    int32_t fw,
    int32_t fh,
    const uint8_t *src,
    size_t src_len,
    int32_t sw,
    int32_t sh,
    uint32_t stride,
    uint32_t fmt,
    int32_t dst_x,
    int32_t dst_y,
    int32_t src_x,
    int32_t src_y
) {
    artery_sys_blit_surface_alpha(
        dst, dst_len, fw, fh, src, src_len, sw, sh, stride, fmt, dst_x, dst_y, src_x, src_y, 255u
    );
}

void artery_sys_blit_surface_scaled(
    uint8_t *dst,
    size_t dst_len,
    int32_t fw,
    int32_t fh,
    const uint8_t *src,
    size_t src_len,
    int32_t sw,
    int32_t sh,
    uint32_t stride,
    uint32_t fmt,
    int32_t dst_x,
    int32_t dst_y,
    int32_t dst_w,
    int32_t dst_h,
    int32_t src_x,
    int32_t src_y,
    int32_t src_w,
    int32_t src_h,
    uint8_t alpha
) {
    if (!dst || !src || fw <= 0 || fh <= 0 || sw <= 0 || sh <= 0 ||
        dst_w <= 0 || dst_h <= 0 || src_w <= 0 || src_h <= 0 ||
        stride < 4u || alpha == 0u) {
        return;
    }

    int swap_rb = (fmt == 0x34324258u || fmt == 0x34324241u); /* XBGR8888 / ABGR8888 */
    int opaque  = (fmt == 1u || fmt == 0x34324258u);          /* XRGB8888 / XBGR8888 */

    if (!swap_rb && dst_w == src_w && dst_h == src_h &&
        src_x >= 0 && src_y >= 0 && src_x + src_w <= sw && src_y + src_h <= sh) {
        artery_sys_blit_surface_alpha(
            dst, dst_len, fw, fh, src, src_len,
            src_w, src_h, stride, fmt, dst_x, dst_y, src_x, src_y, alpha
        );
        return;
    }

    int32_t dx0 = dst_x < 0 ? 0 : dst_x;
    int32_t dy0 = dst_y < 0 ? 0 : dst_y;
    int32_t dx1 = (int64_t)dst_x + (int64_t)dst_w > (int64_t)fw ? fw : dst_x + dst_w;
    int32_t dy1 = (int64_t)dst_y + (int64_t)dst_h > (int64_t)fh ? fh : dst_y + dst_h;
    if (dx0 >= dx1 || dy0 >= dy1) return;

    uint64_t dx_step = ((uint64_t)(uint32_t)src_w << 16) / (uint64_t)(uint32_t)dst_w;
    uint64_t dy_step = ((uint64_t)(uint32_t)src_h << 16) / (uint64_t)(uint32_t)dst_h;
    uint64_t sy_fp = (uint64_t)(uint32_t)(dy0 - dst_y) * dy_step;
    uint32_t ga = (uint32_t)alpha;

    for (int32_t dy = dy0; dy < dy1; dy++) {
        int32_t sy = src_y + (int32_t)(sy_fp >> 16);
        sy_fp += dy_step;
        if (sy < 0) sy = 0;
        if (sy >= sh) sy = sh - 1;

        size_t srow_off = (size_t)sy * (size_t)stride;
        size_t drow_off = (size_t)dy * (size_t)fw * 4u;
        if (srow_off >= src_len || drow_off >= dst_len) continue;

        uint64_t sx_fp = (uint64_t)(uint32_t)(dx0 - dst_x) * dx_step;
        for (int32_t dx = dx0; dx < dx1; dx++) {
            int32_t sx = src_x + (int32_t)(sx_fp >> 16);
            sx_fp += dx_step;
            if (sx < 0) sx = 0;
            if (sx >= sw) sx = sw - 1;

            size_t soff = srow_off + (size_t)sx * 4u;
            size_t doff = drow_off + (size_t)dx * 4u;
            if (soff + 4u > src_len || doff + 4u > dst_len) continue;

            uint32_t sb, sg, sr;
            if (swap_rb) {
                sr = src[soff + 0u];
                sg = src[soff + 1u];
                sb = src[soff + 2u];
            } else {
                sb = src[soff + 0u];
                sg = src[soff + 1u];
                sr = src[soff + 2u];
            }
            uint32_t sa = opaque ? 255u : (uint32_t)src[soff + 3u];
            uint8_t *dp = dst + doff;

            if (opaque && ga == 255u) {
                dp[0] = (uint8_t)sb;
                dp[1] = (uint8_t)sg;
                dp[2] = (uint8_t)sr;
                dp[3] = 0xffu;
            } else if (opaque) {
                uint32_t inv = 255u - ga;
                uint32_t b = (sb * ga + (uint32_t)dp[0] * inv) / 255u;
                uint32_t g = (sg * ga + (uint32_t)dp[1] * inv) / 255u;
                uint32_t r = (sr * ga + (uint32_t)dp[2] * inv) / 255u;
                dp[0] = b > 255u ? 255u : (uint8_t)b;
                dp[1] = g > 255u ? 255u : (uint8_t)g;
                dp[2] = r > 255u ? 255u : (uint8_t)r;
                dp[3] = 0xffu;
            } else if (ga == 255u) {
                if (sa == 255u) {
                    dp[0] = (uint8_t)sb;
                    dp[1] = (uint8_t)sg;
                    dp[2] = (uint8_t)sr;
                    dp[3] = 0xffu;
                } else if (sa > 0u) {
                    uint32_t inv = 255u - sa;
                    uint32_t b = sb + ((uint32_t)dp[0] * inv) / 255u;
                    uint32_t g = sg + ((uint32_t)dp[1] * inv) / 255u;
                    uint32_t r = sr + ((uint32_t)dp[2] * inv) / 255u;
                    dp[0] = b > 255u ? 255u : (uint8_t)b;
                    dp[1] = g > 255u ? 255u : (uint8_t)g;
                    dp[2] = r > 255u ? 255u : (uint8_t)r;
                    dp[3] = 0xffu;
                }
            } else if (sa > 0u) {
                uint32_t eff_a = (sa * ga) / 255u;
                uint32_t inv = 255u - eff_a;
                uint32_t b = (sb * ga + (uint32_t)dp[0] * inv) / 255u;
                uint32_t g = (sg * ga + (uint32_t)dp[1] * inv) / 255u;
                uint32_t r = (sr * ga + (uint32_t)dp[2] * inv) / 255u;
                dp[0] = b > 255u ? 255u : (uint8_t)b;
                dp[1] = g > 255u ? 255u : (uint8_t)g;
                dp[2] = r > 255u ? 255u : (uint8_t)r;
                dp[3] = 0xffu;
            }
        }
    }
}

void artery_sys_fill_rect_alpha(
    uint8_t *dst,
    size_t dst_len,
    int32_t fw,
    int32_t fh,
    int32_t x,
    int32_t y,
    int32_t w,
    int32_t h,
    uint8_t b,
    uint8_t g,
    uint8_t r,
    uint8_t a
) {
    if (!dst || fw <= 0 || fh <= 0 || w <= 0 || h <= 0 || a == 0u) return;
    int32_t x0 = x < 0 ? 0 : x;
    int32_t y0 = y < 0 ? 0 : y;
    int32_t x1 = (int64_t)x + (int64_t)w > (int64_t)fw ? fw : x + w;
    int32_t y1 = (int64_t)y + (int64_t)h > (int64_t)fh ? fh : y + h;
    if (x0 >= x1 || y0 >= y1) return;

    if (a == 255u) {
        uint32_t px = (uint32_t)b | ((uint32_t)g << 8) | ((uint32_t)r << 16) | (0xffu << 24);
        for (int32_t dy = y0; dy < y1; dy++) {
            size_t row_off = (size_t)dy * (size_t)fw * 4u;
            size_t end_off = row_off + (size_t)x1 * 4u;
            if (row_off >= dst_len) break;
            if (end_off <= dst_len && ((uintptr_t)(dst + row_off) & 3u) == 0u) {
                uint32_t *dp = (uint32_t *)(dst + row_off);
                for (int32_t dx = x0; dx < x1; dx++) {
                    dp[dx] = px;
                }
            } else {
                for (int32_t dx = x0; dx < x1; dx++) {
                    size_t off = row_off + (size_t)dx * 4u;
                    if (off + 4u > dst_len) break;
                    dst[off + 0u] = b;
                    dst[off + 1u] = g;
                    dst[off + 2u] = r;
                    dst[off + 3u] = 0xffu;
                }
            }
        }
        return;
    }

    uint32_t sa = (uint32_t)a;
    uint32_t inv = 255u - sa;
    uint32_t sb = (uint32_t)b * sa;
    uint32_t sg = (uint32_t)g * sa;
    uint32_t sr = (uint32_t)r * sa;
    for (int32_t dy = y0; dy < y1; dy++) {
        size_t row_off = (size_t)dy * (size_t)fw * 4u;
        if (row_off >= dst_len) break;
        for (int32_t dx = x0; dx < x1; dx++) {
            size_t off = row_off + (size_t)dx * 4u;
            if (off + 4u > dst_len) break;
            dst[off + 0u] = (uint8_t)((sb + (uint32_t)dst[off + 0u] * inv) / 255u);
            dst[off + 1u] = (uint8_t)((sg + (uint32_t)dst[off + 1u] * inv) / 255u);
            dst[off + 2u] = (uint8_t)((sr + (uint32_t)dst[off + 2u] * inv) / 255u);
            dst[off + 3u] = 0xffu;
        }
    }
}

void artery_sys_rgba_to_bgra_region(
    uint8_t *dst_bgra,
    size_t dst_len,
    int32_t fb_w,
    int32_t fb_h,
    const uint8_t *src_rgba,
    size_t src_len,
    int32_t dst_x,
    int32_t dst_y,
    int32_t w,
    int32_t h,
    int32_t flip_y
) {
    if (!dst_bgra || !src_rgba || fb_w <= 0 || fb_h <= 0 || w <= 0 || h <= 0) return;
    int64_t dx0 = dst_x < 0 ? 0 : (int64_t)dst_x;
    int64_t dy0 = dst_y < 0 ? 0 : (int64_t)dst_y;
    int64_t dx1 = (int64_t)dst_x + (int64_t)w > (int64_t)fb_w ? (int64_t)fb_w : (int64_t)dst_x + (int64_t)w;
    int64_t dy1 = (int64_t)dst_y + (int64_t)h > (int64_t)fb_h ? (int64_t)fb_h : (int64_t)dst_y + (int64_t)h;
    if (dx0 >= dx1 || dy0 >= dy1) return;

    size_t src_stride = (size_t)w * 4u;
    size_t dst_stride = (size_t)fb_w * 4u;
    for (int64_t dy = dy0; dy < dy1; dy++) {
        int64_t rel_y = dy - (int64_t)dst_y;
        int64_t sy = flip_y != 0 ? ((int64_t)h - 1 - rel_y) : rel_y;
        if (sy < 0 || sy >= (int64_t)h) continue;
        size_t srow_off = (size_t)sy * src_stride;
        size_t drow_off = (size_t)dy * dst_stride;
        if (srow_off >= src_len || drow_off >= dst_len) continue;
        for (int64_t dx = dx0; dx < dx1; dx++) {
            int64_t sx = dx - (int64_t)dst_x;
            size_t soff = srow_off + (size_t)sx * 4u;
            size_t doff = drow_off + (size_t)dx * 4u;
            if (soff + 4u > src_len || doff + 4u > dst_len) break;
            dst_bgra[doff + 0u] = src_rgba[soff + 2u];
            dst_bgra[doff + 1u] = src_rgba[soff + 1u];
            dst_bgra[doff + 2u] = src_rgba[soff + 0u];
            dst_bgra[doff + 3u] = 0xffu;
        }
    }
}

void artery_sys_draw_border_alpha(
    uint8_t *dst,
    size_t dst_len,
    int32_t fw,
    int32_t fh,
    int32_t x,
    int32_t y,
    int32_t w,
    int32_t h,
    int32_t thickness,
    uint8_t b,
    uint8_t g,
    uint8_t r,
    uint8_t a
) {
    if (!dst || fw <= 0 || fh <= 0 || w <= 0 || h <= 0 || thickness <= 0 || a == 0u) return;
    if ((int64_t)thickness * 2 >= (int64_t)w || (int64_t)thickness * 2 >= (int64_t)h) {
        artery_sys_fill_rect_alpha(dst, dst_len, fw, fh, x, y, w, h, b, g, r, a);
        return;
    }
    int32_t inner_h = h - 2 * thickness;
    int64_t bot_y = (int64_t)y + (int64_t)(h - thickness);
    int64_t right_x = (int64_t)x + (int64_t)(w - thickness);
    int64_t inner_y = (int64_t)y + (int64_t)thickness;

    artery_sys_fill_rect_alpha(dst, dst_len, fw, fh, x, y, w, thickness, b, g, r, a);
    if (bot_y >= INT32_MIN && bot_y <= INT32_MAX) {
        artery_sys_fill_rect_alpha(dst, dst_len, fw, fh, x, (int32_t)bot_y, w, thickness, b, g, r, a);
    }
    if (inner_y >= INT32_MIN && inner_y <= INT32_MAX) {
        artery_sys_fill_rect_alpha(dst, dst_len, fw, fh, x, (int32_t)inner_y, thickness, inner_h, b, g, r, a);
        if (right_x >= INT32_MIN && right_x <= INT32_MAX) {
            artery_sys_fill_rect_alpha(dst, dst_len, fw, fh, (int32_t)right_x, (int32_t)inner_y, thickness, inner_h, b, g, r, a);
        }
    }
}

static int str_contains_ci(const char *hay, const char *needle) {
    if (!needle || !needle[0]) return 1;
    if (!hay || !hay[0]) return 0;
    size_t nlen = strlen(needle);
    for (const char *p = hay; *p; p++) {
        size_t i = 0;
        while (i < nlen && p[i] && tolower((unsigned char)p[i]) == tolower((unsigned char)needle[i])) {
            i++;
        }
        if (i == nlen) return 1;
    }
    return 0;
}

static int json_append_bytes(char *dst, size_t cap, size_t *pos, const char *s, size_t n) {
    if (!dst || !pos || *pos > cap || n > cap - *pos) return 0;
    if (n > 0) memcpy(dst + *pos, s, n);
    *pos += n;
    return 1;
}

static int json_append_str(char *dst, size_t cap, size_t *pos, const char *s) {
    return json_append_bytes(dst, cap, pos, s, strlen(s));
}

static int json_esc_append(char *dst, size_t cap, size_t *pos, const char *s) {
    if (!s) return 1;
    for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
        unsigned char c = *p;
        if (c == '"' || c == '\\') {
            char esc[2] = { '\\', (char)c };
            if (!json_append_bytes(dst, cap, pos, esc, sizeof(esc))) return 0;
        } else if (c >= 0x20) {
            if (!json_append_bytes(dst, cap, pos, (const char *)&c, 1)) return 0;
        }
    }
    return 1;
}

static int parse_desktop_file(
    const char *path,
    char *name_out, size_t name_cap,
    char *detail_out, size_t detail_cap,
    char *exec_out, size_t exec_cap,
    char *icon_out, size_t icon_cap
) {
    FILE *f = fopen(path, "r");
    if (!f) return -1;
    char line[1024];
    int in_entry = 0;
    int no_display = 0;
    int hidden = 0;
    int is_app = 0;
    name_out[0] = '\0';
    detail_out[0] = '\0';
    exec_out[0] = '\0';
    if (icon_out && icon_cap > 0) icon_out[0] = '\0';
    while (fgets(line, sizeof(line), f)) {
        size_t len = strlen(line);
        if (len > 0 && line[len - 1] != '\n' && !feof(f)) {
            int ch;
            while ((ch = fgetc(f)) != '\n' && ch != EOF) {
                /* discard remainder of overlong physical line */
            }
        }
        while (len > 0 && (line[len - 1] == '\n' || line[len - 1] == '\r')) line[--len] = '\0';
        if (len == 0 || line[0] == '#') continue;
        if (line[0] == '[') {
            in_entry = (strcmp(line, "[Desktop Entry]") == 0);
            continue;
        }
        if (!in_entry) continue;
        if (strncmp(line, "Type=", 5) == 0) {
            is_app = (strcmp(line + 5, "Application") == 0);
        } else if (strncmp(line, "NoDisplay=", 10) == 0) {
            no_display = (strcmp(line + 10, "true") == 0);
        } else if (strncmp(line, "Hidden=", 7) == 0) {
            hidden = (strcmp(line + 7, "true") == 0);
        } else if (strncmp(line, "Name=", 5) == 0 && !name_out[0]) {
            snprintf(name_out, name_cap, "%s", line + 5);
        } else if (strncmp(line, "Comment=", 8) == 0 && !detail_out[0]) {
            snprintf(detail_out, detail_cap, "%s", line + 8);
        } else if (strncmp(line, "GenericName=", 12) == 0 && !detail_out[0]) {
            snprintf(detail_out, detail_cap, "%s", line + 12);
        } else if (strncmp(line, "Exec=", 5) == 0 && !exec_out[0]) {
            snprintf(exec_out, exec_cap, "%s", line + 5);
        } else if (icon_out && icon_cap > 0 && strncmp(line, "Icon=", 5) == 0 && !icon_out[0]) {
            snprintf(icon_out, icon_cap, "%s", line + 5);
        }
    }
    fclose(f);
    if (!is_app || no_display || hidden || !name_out[0] || !exec_out[0]) return -1;
    return 0;
}

static int path_is_under_prefix(const char *path, const char *prefix) {
    if (!path || !prefix || !prefix[0]) return 0;
    size_t plen = strlen(prefix);
    while (plen > 1u && prefix[plen - 1u] == '/') plen--;
    if (strncmp(path, prefix, plen) != 0) return 0;
    return path[plen] == '\0' || path[plen] == '/';
}

static int path_is_pseudo_fs(const char *path) {
    return path_is_under_prefix(path, "/proc")
        || path_is_under_prefix(path, "/sys")
        || path_is_under_prefix(path, "/dev");
}

static int resolved_icon_path_allowed(const char *resolved, char canon_bases[64][PATH_MAX], size_t ncanon) {
    if (!resolved || resolved[0] != '/' || path_is_pseudo_fs(resolved)) return 0;
    if (path_is_under_prefix(resolved, "/nix/store")
        || path_is_under_prefix(resolved, "/usr/share")
        || path_is_under_prefix(resolved, "/run/current-system/sw/share")
        || path_is_under_prefix(resolved, "/etc/profiles")) {
        return 1;
    }
    for (size_t i = 0; i < ncanon; i++) {
        if (canon_bases[i][0] && path_is_under_prefix(resolved, canon_bases[i])) {
            return 1;
        }
    }
    return 0;
}

static int encode_icon_file_data_url(
    const char *path,
    char canon_bases[64][PATH_MAX],
    size_t ncanon,
    char *out_url,
    size_t out_cap
) {
    if (!path || !out_url || out_cap == 0) return -1;
    size_t plen = strlen(path);
    const char *mime = NULL;
    if (plen >= 4 && strcasecmp(path + plen - 4, ".png") == 0) {
        mime = "image/png";
    } else if (plen >= 4 && strcasecmp(path + plen - 4, ".svg") == 0) {
        mime = "image/svg+xml";
    } else if (plen >= 5 && strcasecmp(path + plen - 5, ".webp") == 0) {
        mime = "image/webp";
    } else {
        return -1;
    }
    char resolved[PATH_MAX];
    if (!realpath(path, resolved)) return -1;
    if (!resolved_icon_path_allowed(resolved, canon_bases, ncanon)) return -1;
    /* Open the canonicalized target with O_NOFOLLOW to follow legitimate NixOS /
       XDG theme symlinks while preventing TOCTOU symlink-swap races. */
    int fd = open(resolved, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
    if (fd < 0) return -1;
    struct stat st;
    if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode) || st.st_size <= 0 || st.st_size > 16384) {
        close(fd);
        return -1;
    }
    size_t raw_len = (size_t)st.st_size;
    size_t b64_len = ((raw_len + 2u) / 3u) * 4u;
    size_t prefix_len = 5u + strlen(mime) + 8u; /* "data:" + mime + ";base64," */
    if (prefix_len + b64_len + 1u > out_cap) {
        close(fd);
        return -1;
    }
    uint8_t raw[16384];
    size_t got = 0;
    while (got < raw_len) {
        ssize_t n = read(fd, raw + got, raw_len - got);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) break;
        got += (size_t)n;
    }
    close(fd);
    if (got != raw_len) return -1;
    static const char k_b64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    size_t pos = (size_t)snprintf(out_url, out_cap, "data:%s;base64,", mime);
    size_t i = 0;
    while (i + 3u <= raw_len) {
        uint32_t v = ((uint32_t)raw[i] << 16) | ((uint32_t)raw[i + 1u] << 8) | (uint32_t)raw[i + 2u];
        out_url[pos++] = k_b64[(v >> 18) & 0x3fu];
        out_url[pos++] = k_b64[(v >> 12) & 0x3fu];
        out_url[pos++] = k_b64[(v >> 6) & 0x3fu];
        out_url[pos++] = k_b64[v & 0x3fu];
        i += 3u;
    }
    if (i < raw_len) {
        uint32_t v = (uint32_t)raw[i] << 16;
        if (i + 1u < raw_len) v |= (uint32_t)raw[i + 1u] << 8;
        out_url[pos++] = k_b64[(v >> 18) & 0x3fu];
        out_url[pos++] = k_b64[(v >> 12) & 0x3fu];
        out_url[pos++] = (i + 1u < raw_len) ? k_b64[(v >> 6) & 0x3fu] : '=';
        out_url[pos++] = '=';
    }
    out_url[pos] = '\0';
    return 0;
}

static int icon_name_is_safe(const char *icon_name) {
    if (!icon_name || !icon_name[0]) return 0;
    if (icon_name[0] == '\\') return 0;
    if (icon_name[0] == '/' && !path_is_under_prefix(icon_name, "/nix/store")) return 0;
    if (strstr(icon_name, "..") || strchr(icon_name, '\\')) return 0;
    for (const unsigned char *p = (const unsigned char *)icon_name; *p; p++) {
        if (*p < 0x20 || *p == 0x7f) return 0;
    }
    return 1;
}

static void add_unique_dir(char list[64][512], size_t *count, const char *dir) {
    if (!dir || !dir[0] || *count >= 64u) return;
    for (size_t i = 0; i < *count; i++) {
        if (strcmp(list[i], dir) == 0) return;
    }
    snprintf(list[(*count)++], 512, "%s", dir);
}

static void resolve_icon_url(const char *icon_name, char *out_url, size_t out_cap) {
    if (!out_url || out_cap == 0) return;
    out_url[0] = '\0';
    if (!icon_name_is_safe(icon_name)) return;
    char bases[64][512];
    size_t nb = 0;
    const char *home = getenv("HOME");
    char tmp[512];
    if (home && home[0]) {
        snprintf(tmp, sizeof(tmp), "%s/.local/share", home);
        add_unique_dir(bases, &nb, tmp);
    }
    const char *user = getenv("USER");
    if (user && user[0]) {
        snprintf(tmp, sizeof(tmp), "/etc/profiles/per-user/%s/share", user);
        add_unique_dir(bases, &nb, tmp);
    }
    const char *xdg = getenv("XDG_DATA_DIRS");
    if (xdg && xdg[0]) {
        const char *p = xdg;
        while (*p && nb < 63) {
            const char *c = strchr(p, ':');
            size_t len = c ? (size_t)(c - p) : strlen(p);
            if (len > 0 && p[0] == '/' && len < 480) {
                snprintf(tmp, sizeof(tmp), "%.*s", (int)len, p);
                add_unique_dir(bases, &nb, tmp);
            }
            if (!c) break;
            p = c + 1;
        }
    }
    add_unique_dir(bases, &nb, "/run/current-system/sw/share");
    static _Thread_local char canon_bases[64][PATH_MAX];
    size_t ncanon = 0;
    for (size_t bi = 0; bi < nb; bi++) {
        if (realpath(bases[bi], canon_bases[ncanon])) {
            ncanon++;
        } else {
            snprintf(canon_bases[ncanon++], PATH_MAX, "%s", bases[bi]);
        }
    }
    if (icon_name[0] == '/') {
        /* Only /nix/store/ absolute paths pass icon_name_is_safe. */
        (void)encode_icon_file_data_url(icon_name, canon_bases, ncanon, out_url, out_cap);
        return;
    }
    static const char *color_themes[]  = { "hicolor", "Adwaita", "Papirus", "breeze", "gnome" };
    static const char *raster_sizes[]  = { "48x48", "64x64", "32x32", "128x128", "256x256", "24x24", "16x16" };
    static const char *subdirs[]       = { "apps", "categories" };
    static const char *raster_exts[]   = { "png", "webp" };
    static const char *svg_themes[]    = { "hicolor", "Adwaita", "Papirus", "breeze", "breeze-dark", "gnome" };
    static const char *svg_sizes[]     = { "scalable", "48x48", "64x64", "32x32", "128x128" };
    static const char *breeze_sizes[]  = { "48", "32", "64", "22" };
    char cand[1024];

    /* Pass 1: Prefer colorful raster PNG/WebP across all XDG bases so the shell
       renders directly without SVG rasterization. */
    char tdir[768];
    for (size_t ti = 0; ti < 5; ti++) {
        for (size_t bi = 0; bi < nb; bi++) {
            int tn = snprintf(tdir, sizeof(tdir), "%s/icons/%s", bases[bi], color_themes[ti]);
            if (tn < 0 || (size_t)tn >= sizeof(tdir) || access(tdir, F_OK) != 0) continue;
            for (size_t si = 0; si < 7; si++) {
                for (size_t sdi = 0; sdi < 2; sdi++) {
                    for (size_t ei = 0; ei < 2; ei++) {
                        int cn = snprintf(cand, sizeof(cand), "%s/%s/%s/%s.%s",
                                          tdir, raster_sizes[si], subdirs[sdi], icon_name, raster_exts[ei]);
                        if (cn < 0 || (size_t)cn >= sizeof(cand)) continue;
                        if (encode_icon_file_data_url(cand, canon_bases, ncanon, out_url, out_cap) == 0) return;
                    }
                }
            }
        }
    }
    for (size_t bi = 0; bi < nb; bi++) {
        int tn = snprintf(tdir, sizeof(tdir), "%s/pixmaps", bases[bi]);
        if (tn < 0 || (size_t)tn >= sizeof(tdir) || access(tdir, F_OK) != 0) continue;
        for (size_t ei = 0; ei < 2; ei++) {
            int cn = snprintf(cand, sizeof(cand), "%s/%s.%s", tdir, icon_name, raster_exts[ei]);
            if (cn < 0 || (size_t)cn >= sizeof(cand)) continue;
            if (encode_icon_file_data_url(cand, canon_bases, ncanon, out_url, out_cap) == 0) return;
        }
    }

    /* Pass 2: SVG icons (rasterized to PNG in IPC server before reaching the shell). */
    for (size_t ti = 0; ti < 6; ti++) {
        for (size_t bi = 0; bi < nb; bi++) {
            int tn = snprintf(tdir, sizeof(tdir), "%s/icons/%s", bases[bi], svg_themes[ti]);
            if (tn < 0 || (size_t)tn >= sizeof(tdir) || access(tdir, F_OK) != 0) continue;
            for (size_t si = 0; si < 5; si++) {
                for (size_t sdi = 0; sdi < 2; sdi++) {
                    int cn = snprintf(cand, sizeof(cand), "%s/%s/%s/%s.svg",
                                      tdir, svg_sizes[si], subdirs[sdi], icon_name);
                    if (cn < 0 || (size_t)cn >= sizeof(cand)) continue;
                    if (encode_icon_file_data_url(cand, canon_bases, ncanon, out_url, out_cap) == 0) return;
                }
            }
            for (size_t sdi = 0; sdi < 2; sdi++) {
                for (size_t bsi = 0; bsi < 4; bsi++) {
                    int cn = snprintf(cand, sizeof(cand), "%s/%s/%s/%s.svg",
                                      tdir, subdirs[sdi], breeze_sizes[bsi], icon_name);
                    if (cn < 0 || (size_t)cn >= sizeof(cand)) continue;
                    if (encode_icon_file_data_url(cand, canon_bases, ncanon, out_url, out_cap) == 0) return;
                }
            }
        }
    }
    for (size_t bi = 0; bi < nb; bi++) {
        int cn = snprintf(cand, sizeof(cand), "%s/pixmaps/%s.svg", bases[bi], icon_name);
        if (cn < 0 || (size_t)cn >= sizeof(cand)) continue;
        if (encode_icon_file_data_url(cand, canon_bases, ncanon, out_url, out_cap) == 0) return;
    }

    /* Pass 3: Monochrome HighContrast raster fallback (e.g. generic icon names). */
    for (size_t bi = 0; bi < nb; bi++) {
        int tn = snprintf(tdir, sizeof(tdir), "%s/icons/HighContrast", bases[bi]);
        if (tn < 0 || (size_t)tn >= sizeof(tdir) || access(tdir, F_OK) != 0) continue;
        for (size_t si = 0; si < 7; si++) {
            for (size_t sdi = 0; sdi < 2; sdi++) {
                int cn = snprintf(cand, sizeof(cand), "%s/%s/%s/%s.png",
                                  tdir, raster_sizes[si], subdirs[sdi], icon_name);
                if (cn < 0 || (size_t)cn >= sizeof(cand)) continue;
                if (encode_icon_file_data_url(cand, canon_bases, ncanon, out_url, out_cap) == 0) return;
            }
        }
    }
}

static size_t collect_app_dirs(char dirs[64][512]) {
    size_t n = 0;
    char tmp[512];
    const char *home = getenv("HOME");
    if (home && home[0]) {
        snprintf(tmp, sizeof(tmp), "%s/.local/share/applications", home);
        add_unique_dir(dirs, &n, tmp);
    }
    const char *user = getenv("USER");
    if (user && user[0]) {
        snprintf(tmp, sizeof(tmp), "/etc/profiles/per-user/%s/share/applications", user);
        add_unique_dir(dirs, &n, tmp);
    }
    const char *xdg = getenv("XDG_DATA_DIRS");
    if (xdg && xdg[0]) {
        const char *p = xdg;
        while (*p && n < 62) {
            const char *c = strchr(p, ':');
            size_t len = c ? (size_t)(c - p) : strlen(p);
            if (len > 0 && p[0] == '/' && len < 480) {
                snprintf(tmp, sizeof(tmp), "%.*s/applications", (int)len, p);
                add_unique_dir(dirs, &n, tmp);
            }
            if (!c) break;
            p = c + 1;
        }
    }
    add_unique_dir(dirs, &n, "/run/current-system/sw/share/applications");
    add_unique_dir(dirs, &n, "/usr/share/applications");
    return n;
}

#define DESKTOP_SEEN_INIT_SLOTS 256u
#define DESKTOP_ICON_URL_CAP 24576u

static uint32_t desktop_name_hash(const char *s) {
    uint32_t h = 2166136261u;
    while (*s) {
        h ^= (uint8_t)*s++;
        h *= 16777619u;
    }
    return h;
}

typedef struct {
    char **slots;   /* open-addressing table of heap-allocated full names; NULL = empty */
    size_t cap;     /* number of slots (power of two) */
    size_t nseen;   /* number of stored names */
} desktop_seen_set;

static int desktop_seen_contains(const desktop_seen_set *set, const char *name) {
    if (set->nseen == 0u || set->cap == 0u) return 0;
    const size_t mask = set->cap - 1u;
    const size_t h = (size_t)desktop_name_hash(name) & mask;
    for (size_t probe = 0; probe < set->cap; probe++) {
        const char *entry = set->slots[(h + probe) & mask];
        if (!entry) return 0;
        if (strcmp(entry, name) == 0) return 1;
    }
    return 0;
}

static int desktop_seen_grow(desktop_seen_set *set) {
    const size_t new_cap = set->cap ? set->cap * 2u : DESKTOP_SEEN_INIT_SLOTS;
    char **new_slots = (char **)calloc(new_cap, sizeof(*new_slots));
    if (!new_slots) return -1;
    const size_t mask = new_cap - 1u;
    for (size_t i = 0; i < set->cap; i++) {
        char *entry = set->slots[i];
        if (!entry) continue;
        size_t slot = (size_t)desktop_name_hash(entry) & mask;
        while (new_slots[slot]) slot = (slot + 1u) & mask;
        new_slots[slot] = entry;
    }
    free(set->slots);
    set->slots = new_slots;
    set->cap = new_cap;
    return 0;
}

static void desktop_seen_insert(desktop_seen_set *set, const char *name) {
    if (desktop_seen_contains(set, name)) return;
    /* Keep load factor <= 0.7 so linear probes stay short. */
    if (set->cap == 0u || (set->nseen + 1u) * 10u > set->cap * 7u) {
        if (desktop_seen_grow(set) != 0) return;
    }
    char *copy = strdup(name);
    if (!copy) return; /* OOM: degrade dedup gracefully rather than abort scan */
    const size_t mask = set->cap - 1u;
    size_t slot = (size_t)desktop_name_hash(copy) & mask;
    while (set->slots[slot]) slot = (slot + 1u) & mask;
    set->slots[slot] = copy;
    set->nseen++;
}

static void desktop_seen_free(desktop_seen_set *set) {
    for (size_t i = 0; i < set->cap; i++) free(set->slots[i]);
    free(set->slots);
}

int32_t artery_sys_scan_desktop_apps(const char *filter, uint8_t *out_buf, size_t out_cap) {
    if (!out_buf || out_cap < 4) return -EINVAL;
    char *dst = (char *)out_buf;
    size_t pos = 0;
    dst[pos++] = '[';

    /* Reused per-thread scratch for the base64 icon data URL; avoids a 24 KiB
       malloc/free on every scan and is safe across concurrent callers. */
    static _Thread_local char icon_url[DESKTOP_ICON_URL_CAP];

    char dirs[64][512];
    size_t ndirs = collect_app_dirs(dirs);
    desktop_seen_set seen = { 0 };
    size_t emitted = 0;

    for (size_t di = 0; di < ndirs && emitted < 64; di++) {
        DIR *d = opendir(dirs[di]);
        if (!d) continue;
        struct dirent *ent;
        while ((ent = readdir(d)) != NULL && emitted < 64) {
            size_t nlen = strlen(ent->d_name);
            if (nlen < 9 || strcmp(ent->d_name + nlen - 8, ".desktop") != 0) continue;
            if (desktop_seen_contains(&seen, ent->d_name)) continue;
            char full[1024];
            snprintf(full, sizeof(full), "%s/%s", dirs[di], ent->d_name);
            char name[256], detail[256], exec_cmd[512], icon_name[256];
            if (parse_desktop_file(full, name, sizeof(name), detail, sizeof(detail), exec_cmd, sizeof(exec_cmd), icon_name, sizeof(icon_name)) != 0) {
                continue;
            }
            desktop_seen_insert(&seen, ent->d_name);
            if (filter && filter[0]) {
                if (!str_contains_ci(name, filter) && !str_contains_ci(detail, filter) && !str_contains_ci(ent->d_name, filter)) {
                    continue;
                }
            }
            icon_url[0] = '\0';
            resolve_icon_url(icon_name, icon_url, DESKTOP_ICON_URL_CAP);
            /* Reserve 2 bytes for closing ']' and NUL; build transactionally into cur. */
            const size_t body_cap = out_cap - 2u;
            for (int with_icon = (icon_url[0] != '\0') ? 1 : 0; with_icon >= 0; with_icon--) {
                size_t cur = pos;
                int ok = 1;
                if (emitted > 0) ok = json_append_str(dst, body_cap, &cur, ",");
                if (ok) ok = json_append_str(dst, body_cap, &cur, "{\"id\":\"");
                if (ok) ok = json_esc_append(dst, body_cap, &cur, ent->d_name);
                if (ok) ok = json_append_str(dst, body_cap, &cur, "\",\"name\":\"");
                if (ok) ok = json_esc_append(dst, body_cap, &cur, name);
                if (ok) ok = json_append_str(dst, body_cap, &cur, "\",\"detail\":\"");
                if (ok) ok = json_esc_append(dst, body_cap, &cur, detail);
                if (ok && with_icon) {
                    ok = json_append_str(dst, body_cap, &cur, "\",\"icon\":\"");
                    if (ok) ok = json_esc_append(dst, body_cap, &cur, icon_url);
                }
                if (ok) ok = json_append_str(dst, body_cap, &cur, "\"}");
                if (ok) {
                    pos = cur;
                    emitted++;
                    break;
                }
                if (!with_icon) break;
            }
        }
        closedir(d);
    }

    desktop_seen_free(&seen);
    dst[pos++] = ']';
    dst[pos] = '\0';
    return (int32_t)pos;
}

static int desktop_app_id_valid(const char *app_id) {
    if (!app_id) return 0;
    size_t len = strlen(app_id);
    if (len < 9 || len >= 256) return 0;
    if (strcmp(app_id + len - 8, ".desktop") != 0) return 0;
    if (strchr(app_id, '/') || strchr(app_id, '\\')) return 0;
    if (strstr(app_id, "..")) return 0;
    return 1;
}

/* Reads Exec= from an already-open fd; takes ownership of fd and always closes it. */
static int read_desktop_exec_fd(int fd, char *exec_out, size_t exec_cap) {
    if (fd < 0 || !exec_out || exec_cap == 0) {
        if (fd >= 0) close(fd);
        return -1;
    }
    FILE *f = fdopen(fd, "r");
    if (!f) {
        close(fd);
        return -1;
    }
    char line[4096];
    int in_entry = 0;
    int no_display = 0;
    int hidden = 0;
    int is_app = 0;
    char name[256] = "";
    exec_out[0] = '\0';
    while (fgets(line, sizeof(line), f)) {
        size_t len = strlen(line);
        if (len > 0 && line[len - 1] != '\n') {
            int ch = fgetc(f);
            if (ch != EOF) {
                while (ch != '\n' && ch != EOF) ch = fgetc(f);
                continue;
            }
        }
        while (len > 0 && (line[len - 1] == '\n' || line[len - 1] == '\r')) line[--len] = '\0';
        if (len == 0 || line[0] == '#') continue;
        if (line[0] == '[') {
            in_entry = (strcmp(line, "[Desktop Entry]") == 0);
            continue;
        }
        if (!in_entry) continue;
        if (strncmp(line, "Type=", 5) == 0) {
            is_app = (strcmp(line + 5, "Application") == 0);
        } else if (strncmp(line, "NoDisplay=", 10) == 0) {
            no_display = (strcmp(line + 10, "true") == 0);
        } else if (strncmp(line, "Hidden=", 7) == 0) {
            hidden = (strcmp(line + 7, "true") == 0);
        } else if (strncmp(line, "Name=", 5) == 0 && !name[0]) {
            snprintf(name, sizeof(name), "%s", line + 5);
        } else if (strncmp(line, "Exec=", 5) == 0 && !exec_out[0]) {
            if (len - 5 >= exec_cap) {
                exec_out[0] = '\0';
                continue;
            }
            memcpy(exec_out, line + 5, len - 4);
        }
    }
    fclose(f);
    if (!is_app || no_display || hidden || !name[0] || !exec_out[0]) return -1;
    return 0;
}

#define DESKTOP_EXEC_MAX_ARGS 64

/*
 * Tokenize a freedesktop Exec= value per the Desktop Entry Specification:
 * arguments split on unquoted whitespace, double quotes group arguments, and
 * backslash escapes ("\\\"", "\\`", "\\$", "\\\\" inside quotes; any char outside).
 * Field codes (%% and f/F/u/U/d/D/n/N/v/m/c/i/k) never invoke a shell; %% yields a
 * literal '%', and other supported codes expand to empty (tokens consisting solely
 * of such codes are omitted). Returns argc >= 1 or -1 on malformed input.
 */
static int desktop_exec_tokenize(const char *exec, char *argv[DESKTOP_EXEC_MAX_ARGS + 1], char *storage, size_t storage_cap) {
    if (!exec || !argv || !storage || storage_cap < 2) return -1;
    size_t sp = 0;
    size_t argc = 0;
    const char *p = exec;
    while (*p) {
        while (*p == ' ' || *p == '\t') p++;
        if (!*p) break;
        if (argc >= DESKTOP_EXEC_MAX_ARGS) return -1;
        size_t start = sp;
        int in_quotes = 0;
        int has_literal = 0;
        while (*p) {
            char c = *p;
            if (!in_quotes && (c == ' ' || c == '\t')) break;
            if (c == '"') {
                in_quotes = !in_quotes;
                has_literal = 1;
                p++;
                continue;
            }
            if (c == '\\') {
                p++;
                if (!*p) return -1;
                char next = *p;
                if (in_quotes && next != '"' && next != '`' && next != '$' && next != '\\') {
                    return -1;
                }
                if (sp + 1 >= storage_cap) return -1;
                storage[sp++] = next;
                has_literal = 1;
                p++;
                continue;
            }
            if (c == '%') {
                char code = p[1];
                if (!code) return -1;
                if (code == '%') {
                    if (sp + 1 >= storage_cap) return -1;
                    storage[sp++] = '%';
                    has_literal = 1;
                    p += 2;
                    continue;
                }
                if (strchr("fFuUdDnNvcmick", code) == NULL) return -1;
                p += 2;
                continue;
            }
            if (sp + 1 >= storage_cap) return -1;
            storage[sp++] = c;
            has_literal = 1;
            p++;
        }
        if (in_quotes) return -1;
        if (!has_literal) continue;
        if (sp >= storage_cap) return -1;
        storage[sp++] = '\0';
        argv[argc++] = &storage[start];
    }
    if (argc == 0 || !argv[0][0]) return -1;
    argv[argc] = NULL;
    return (int)argc;
}

int32_t artery_sys_launch_desktop_app_env(
    const char *app_id,
    const char *wayland_display,
    const char *ipc_socket,
    const char *xdg_current_desktop,
    const char *xdg_session_type,
    int32_t display_set,
    const char *display,
    const char *viewport_log
) {
    if (!desktop_app_id_valid(app_id)) return -EINVAL;
    ArteryChildEnvView env = {
        wayland_display, ipc_socket, xdg_current_desktop, xdg_session_type,
        display_set, display, viewport_log
    };
    const char *env_keys[12] = { 0 };
    const char *env_vals[12] = { 0 };
    size_t env_n = append_child_env_overrides(env_keys, env_vals, 0, 12, &env, 0);
    char dirs[64][512];
    size_t ndirs = collect_app_dirs(dirs);
    for (size_t di = 0; di < ndirs; di++) {
        char full[1024];
        int fn = snprintf(full, sizeof(full), "%s/%s", dirs[di], app_id);
        if (fn < 0 || (size_t)fn >= sizeof(full)) continue;
        char resolved[PATH_MAX];
        if (!realpath(full, resolved) || path_is_pseudo_fs(resolved)) continue;
        /* Canonicalized target avoids O_NOFOLLOW failing on NixOS/Flatpak
           .desktop symlinks while still preventing TOCTOU symlink swaps. */
        int fd = open(resolved, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
        if (fd < 0) continue;
        struct stat st;
        if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode)) {
            close(fd);
            continue;
        }
        char exec_cmd[4096];
        if (read_desktop_exec_fd(fd, exec_cmd, sizeof(exec_cmd)) != 0) {
            continue;
        }
        char argv_storage[8192];
        char *argv[DESKTOP_EXEC_MAX_ARGS + 1];
        if (desktop_exec_tokenize(exec_cmd, argv, argv_storage, sizeof(argv_storage)) < 0) {
            return -EINVAL;
        }
        posix_spawn_file_actions_t fa;
        if (posix_spawn_file_actions_init(&fa) != 0) return -ENOMEM;
        posix_spawnattr_t attr;
        if (posix_spawnattr_init(&attr) != 0) {
            posix_spawn_file_actions_destroy(&fa);
            return -ENOMEM;
        }
        sigset_t empty_mask;
        sigemptyset(&empty_mask);
        sigset_t def_sigs;
        sigemptyset(&def_sigs);
        sigaddset(&def_sigs, SIGPIPE);
        int rc = posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF);
        if (rc == 0) rc = posix_spawnattr_setsigmask(&attr, &empty_mask);
        if (rc == 0) rc = posix_spawnattr_setsigdefault(&attr, &def_sigs);
        char **child_envp = NULL;
        if (rc == 0) {
            child_envp = build_envp_overrides(NULL, env_keys, env_vals, env_n);
            if (!child_envp) rc = errno ? errno : ENOMEM;
        }
        pid_t pid = -1;
        if (rc == 0) {
            rc = posix_spawnp(&pid, argv[0], &fa, &attr, argv, child_envp);
        }
        free_owned_envp(child_envp);
        posix_spawn_file_actions_destroy(&fa);
        posix_spawnattr_destroy(&attr);
        if (rc != 0 || pid <= 0) return -(rc > 0 ? rc : EIO);
        return 0;
    }
    return -ENOENT;
}

int32_t artery_sys_launch_desktop_app(const char *app_id) {
    return artery_sys_launch_desktop_app_env(app_id, NULL, NULL, NULL, NULL, 0, NULL, NULL);
}

void artery_sys_fill_bg(uint8_t *dst, size_t dst_len, uint8_t b, uint8_t g, uint8_t r) {
    if (!dst || dst_len < 4) return;
    uint32_t px = (uint32_t)b | ((uint32_t)g << 8) | ((uint32_t)r << 16) | (0xffu << 24);
    size_t n = dst_len / 4u;
    if (((uintptr_t)dst & 3u) == 0u) {
        uint32_t *p = (uint32_t *)dst;
        for (size_t i = 0; i < n; i++) {
            p[i] = px;
        }
    } else {
        for (size_t i = 0; i < n; i++) {
            memcpy(dst + i * 4u, &px, 4u);
        }
    }
}

/* ---- Status bar telemetry & PipeWire volume control ---- */

static pthread_mutex_t g_sample_mu = PTHREAD_MUTEX_INITIALIZER;

static void status_child_env_copy(ArteryChildEnvBuf *out);

static int spawn_capture_stdout(
    const char *const argv[],
    int *out_read_fd,
    pid_t *out_pid,
    const ArteryChildEnvView *env
) {
    int fds[2] = { -1, -1 };
    if (pipe2(fds, O_CLOEXEC) != 0) {
        return -errno;
    }
    if (fds[0] <= 2) {
        int hi = fcntl(fds[0], F_DUPFD_CLOEXEC, 3);
        if (hi < 0) {
            int err = errno;
            close(fds[0]);
            close(fds[1]);
            return -err;
        }
        close(fds[0]);
        fds[0] = hi;
    }
    if (fds[1] <= 2) {
        int hi = fcntl(fds[1], F_DUPFD_CLOEXEC, 3);
        if (hi < 0) {
            int err = errno;
            close(fds[0]);
            close(fds[1]);
            return -err;
        }
        close(fds[1]);
        fds[1] = hi;
    }
    int rflags = fcntl(fds[0], F_GETFL, 0);
    if (rflags >= 0) {
        (void)fcntl(fds[0], F_SETFL, rflags | O_NONBLOCK);
    }

    posix_spawn_file_actions_t fa;
    if (posix_spawn_file_actions_init(&fa) != 0) {
        close(fds[0]);
        close(fds[1]);
        return -ENOMEM;
    }
    posix_spawnattr_t attr;
    if (posix_spawnattr_init(&attr) != 0) {
        posix_spawn_file_actions_destroy(&fa);
        close(fds[0]);
        close(fds[1]);
        return -ENOMEM;
    }

    sigset_t empty_mask;
    sigemptyset(&empty_mask);
    sigset_t dfl_sigs;
    sigemptyset(&dfl_sigs);
    sigaddset(&dfl_sigs, SIGPIPE);
    int rc = posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF);
    if (rc == 0) rc = posix_spawnattr_setsigmask(&attr, &empty_mask);
    if (rc == 0) rc = posix_spawnattr_setsigdefault(&attr, &dfl_sigs);
    if (rc == 0) rc = posix_spawn_file_actions_addopen(&fa, STDIN_FILENO, "/dev/null", O_RDONLY, 0);
    if (rc == 0) rc = posix_spawn_file_actions_adddup2(&fa, fds[1], STDOUT_FILENO);
    if (rc == 0) rc = posix_spawn_file_actions_addopen(&fa, STDERR_FILENO, "/dev/null", O_WRONLY, 0);
    if (rc == 0 && fds[0] != STDOUT_FILENO && fds[0] != STDERR_FILENO) {
        rc = posix_spawn_file_actions_addclose(&fa, fds[0]);
    }
    if (rc == 0) rc = posix_spawn_file_actions_addclose(&fa, fds[1]);

    char **child_envp = NULL;
    if (rc == 0) {
        const char *keys[12] = { 0 };
        const char *vals[12] = { 0 };
        size_t env_n = append_child_env_overrides(keys, vals, 0, 12, env, 0);
        child_envp = build_envp_overrides(NULL, keys, vals, env_n);
        if (!child_envp) rc = errno ? errno : ENOMEM;
    }
    pid_t pid = -1;
    if (rc == 0) {
        rc = posix_spawnp(&pid, argv[0], &fa, &attr, (char *const *)argv, child_envp);
    }
    free_owned_envp(child_envp);
    posix_spawn_file_actions_destroy(&fa);
    posix_spawnattr_destroy(&attr);
    close(fds[1]);
    if (rc != 0 || pid <= 0) {
        close(fds[0]);
        return rc > 0 ? -rc : -EIO;
    }
    *out_read_fd = fds[0];
    *out_pid = pid;
    return 0;
}

static int run_cmd_capture_timeout(
    const char *const argv[],
    char *out,
    size_t cap,
    int timeout_ms,
    const ArteryChildEnvView *env
) {
    int read_fd = -1;
    pid_t pid = -1;
    int rc = spawn_capture_stdout(argv, &read_fd, &pid, env);
    if (rc != 0) {
        return rc;
    }

    size_t pos = 0;
    if (out && cap > 0) out[0] = '\0';
    uint64_t deadline_ns = artery_sys_monotonic_ns() + (uint64_t)(timeout_ms > 0 ? timeout_ms : 250) * 1000000ULL;
    for (;;) {
        uint64_t now_ns = artery_sys_monotonic_ns();
        if (now_ns >= deadline_ns) {
            kill(pid, SIGKILL);
            break;
        }
        uint64_t rem_ms_u64 = (deadline_ns - now_ns) / 1000000ULL;
        int rem_ms = rem_ms_u64 > (uint64_t)INT_MAX ? INT_MAX : (int)rem_ms_u64;
        if (rem_ms < 1) rem_ms = 1;
        struct pollfd pfd = { .fd = read_fd, .events = POLLIN, .revents = 0 };
        int pr = poll(&pfd, 1, rem_ms);
        if (pr < 0) {
            if (errno == EINTR) continue;
            kill(pid, SIGKILL);
            break;
        }
        if (pr == 0) {
            kill(pid, SIGKILL);
            break;
        }
        if (pfd.revents & (POLLIN | POLLHUP | POLLERR)) {
            char tmp[256];
            ssize_t n = read(read_fd, tmp, sizeof(tmp));
            if (n > 0) {
                if (out && cap > 1 && pos < cap - 1) {
                    size_t take = (size_t)n;
                    if (take > cap - 1 - pos) take = cap - 1 - pos;
                    memcpy(out + pos, tmp, take);
                    pos += take;
                    out[pos] = '\0';
                }
                continue;
            }
            if (n == 0) break;
            if (errno == EAGAIN || errno == EWOULDBLOCK) continue;
            if (errno == EINTR) continue;
            kill(pid, SIGKILL);
            break;
        }
    }
    close(read_fd);
    int status = 0;
    pid_t wpid = -1;
    do {
        wpid = waitpid(pid, &status, 0);
    } while (wpid < 0 && errno == EINTR);
    if (wpid < 0) {
        return -errno;
    }
    if (WIFEXITED(status) && WEXITSTATUS(status) == 0) {
        return 0;
    }
    return -EIO;
}

static void read_wpctl_volume(
    const char *node,
    double *out_vol,
    int *out_muted,
    const ArteryChildEnvView *env
) {
    *out_vol = -1.0;
    *out_muted = 0;
    const char *argv[] = { "wpctl", "get-volume", node, NULL };
    char buf[256];
    if (run_cmd_capture_timeout(argv, buf, sizeof(buf), 250, env) != 0) {
        return;
    }
    const char *vp = strstr(buf, "Volume:");
    if (!vp) return;
    double v = strtod(vp + 7, NULL);
    if (v >= 0.0) {
        *out_vol = v;
    }
    if (strstr(buf, "[MUTED]") != NULL) {
        *out_muted = 1;
    }
}

static double sample_cpu_pct(void) {
    static int s_has_prev = 0;
    static uint64_t s_prev_total = 0;
    static uint64_t s_prev_idle = 0;

    FILE *f = fopen("/proc/stat", "r");
    if (!f) return -1.0;
    char line[512];
    int ok = (fgets(line, sizeof(line), f) != NULL);
    fclose(f);
    if (!ok) return -1.0;

    unsigned long long user = 0, nice = 0, sys = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0;
    int parsed = sscanf(line, "cpu %llu %llu %llu %llu %llu %llu %llu %llu",
                        &user, &nice, &sys, &idle, &iowait, &irq, &softirq, &steal);
    if (parsed < 4) return -1.0;

    uint64_t idle_all = (uint64_t)idle + (uint64_t)iowait;
    uint64_t total = (uint64_t)user + (uint64_t)nice + (uint64_t)sys + idle_all
                     + (uint64_t)irq + (uint64_t)softirq + (uint64_t)steal;
    if (!s_has_prev) {
        s_has_prev = 1;
        s_prev_total = total;
        s_prev_idle = idle_all;
        return -1.0;
    }
    uint64_t dt = (total >= s_prev_total) ? (total - s_prev_total) : 0;
    uint64_t di = (idle_all >= s_prev_idle) ? (idle_all - s_prev_idle) : 0;
    s_prev_total = total;
    s_prev_idle = idle_all;
    if (dt == 0) return 0.0;
    uint64_t busy = (dt >= di) ? (dt - di) : 0;
    double pct = (double)busy * 100.0 / (double)dt;
    if (pct < 0.0) pct = 0.0;
    if (pct > 100.0) pct = 100.0;
    return pct;
}

static void sample_meminfo(double *out_pct, double *out_used_mib, double *out_total_mib) {
    *out_pct = -1.0;
    *out_used_mib = 0.0;
    *out_total_mib = 0.0;
    FILE *f = fopen("/proc/meminfo", "r");
    if (!f) return;
    unsigned long long mem_total = 0, mem_avail = 0, mem_free = 0;
    int have_avail = 0;
    char line[256];
    while (fgets(line, sizeof(line), f)) {
        unsigned long long val = 0;
        if (sscanf(line, "MemTotal: %llu kB", &val) == 1) {
            mem_total = val;
        } else if (sscanf(line, "MemAvailable: %llu kB", &val) == 1) {
            mem_avail = val;
            have_avail = 1;
        } else if (sscanf(line, "MemFree: %llu kB", &val) == 1) {
            mem_free = val;
        }
    }
    fclose(f);
    if (mem_total == 0) return;
    unsigned long long avail = have_avail ? mem_avail : mem_free;
    unsigned long long used = (mem_total >= avail) ? (mem_total - avail) : 0;
    *out_pct = (double)used * 100.0 / (double)mem_total;
    *out_used_mib = (double)used / 1024.0;
    *out_total_mib = (double)mem_total / 1024.0;
}

static void sample_loadavg(double *out_1m, double *out_5m, double *out_15m) {
    *out_1m = 0.0;
    *out_5m = 0.0;
    *out_15m = 0.0;
    FILE *f = fopen("/proc/loadavg", "r");
    if (!f) return;
    char line[128];
    if (fgets(line, sizeof(line), f)) {
        (void)sscanf(line, "%lf %lf %lf", out_1m, out_5m, out_15m);
    }
    fclose(f);
}

static void sample_net_rates(double *out_rx, double *out_tx) {
    static int s_has_prev = 0;
    static uint64_t s_prev_rx = 0;
    static uint64_t s_prev_tx = 0;
    static uint64_t s_prev_ns = 0;

    *out_rx = 0.0;
    *out_tx = 0.0;
    FILE *f = fopen("/proc/net/dev", "r");
    if (!f) return;
    char line[512];
    int line_no = 0;
    uint64_t sum_rx = 0, sum_tx = 0;
    while (fgets(line, sizeof(line), f)) {
        line_no++;
        if (line_no <= 2) continue;
        char *colon = strchr(line, ':');
        if (!colon) continue;
        *colon = '\0';
        char *iface = line;
        while (*iface == ' ' || *iface == '\t') iface++;
        char *end = iface + strlen(iface);
        while (end > iface && (end[-1] == ' ' || end[-1] == '\t')) *--end = '\0';
        if (strcmp(iface, "lo") == 0 || iface[0] == '\0') continue;
        unsigned long long rx = 0, tx = 0;
        if (sscanf(colon + 1, "%llu %*llu %*llu %*llu %*llu %*llu %*llu %*llu %llu",
                   &rx, &tx) == 2) {
            sum_rx += (uint64_t)rx;
            sum_tx += (uint64_t)tx;
        }
    }
    fclose(f);

    uint64_t now_ns = artery_sys_monotonic_ns();
    if (s_has_prev && now_ns > s_prev_ns) {
        double dt = (double)(now_ns - s_prev_ns) / 1000000000.0;
        if (dt > 0.0) {
            *out_rx = (sum_rx >= s_prev_rx) ? (double)(sum_rx - s_prev_rx) / dt : 0.0;
            *out_tx = (sum_tx >= s_prev_tx) ? (double)(sum_tx - s_prev_tx) / dt : 0.0;
        }
    }
    s_prev_rx = sum_rx;
    s_prev_tx = sum_tx;
    s_prev_ns = now_ns;
    s_has_prev = 1;
}

static unsigned long long statvfs_bytes_clamped(unsigned long long blocks, unsigned long long frsize) {
    const unsigned long long cap = (unsigned long long)LLONG_MAX;
    if (frsize != 0 && blocks > cap / frsize) return cap;
    return blocks * frsize;
}

static int32_t sample_status_impl_c(
    uint8_t *out_buf,
    size_t out_cap,
    const ArteryChildEnvView *env
) {
    if (!out_buf || out_cap < 32) return -EINVAL;

    double cpu = sample_cpu_pct();
    double mem_pct = -1.0, mem_used_mib = 0.0, mem_total_mib = 0.0;
    sample_meminfo(&mem_pct, &mem_used_mib, &mem_total_mib);
    double load1 = 0.0, load5 = 0.0, load15 = 0.0;
    sample_loadavg(&load1, &load5, &load15);
    double net_rx = 0.0, net_tx = 0.0;
    sample_net_rates(&net_rx, &net_tx);

    struct stat st_root;
    struct statvfs vfs_root;
    int have_root = (stat("/", &st_root) == 0 && statvfs("/", &vfs_root) == 0);
    long long root_free = -1;
    long long root_total = -1;
    double root_used_pct = 0.0;
    if (have_root) {
        unsigned long long tot = statvfs_bytes_clamped((unsigned long long)vfs_root.f_blocks, (unsigned long long)vfs_root.f_frsize);
        unsigned long long avail = statvfs_bytes_clamped((unsigned long long)vfs_root.f_bavail, (unsigned long long)vfs_root.f_frsize);
        if (avail > tot) avail = tot;
        root_free = (long long)avail;
        root_total = (long long)tot;
        root_used_pct = tot > 0 ? (double)(tot - avail) * 100.0 / (double)tot : 0.0;
    }

    const char *probe_games_env = getenv("ARTERY_STATUS_PROBE_GAMES");
    int probe_games = (probe_games_env && probe_games_env[0] &&
                       strcmp(probe_games_env, "0") != 0 && strcmp(probe_games_env, "false") != 0);
    int have_games = 0;
    long long games_free = 0;
    long long games_total = 0;
    double games_used_pct = 0.0;
    if (probe_games && have_root) {
        struct stat st_games;
        struct statvfs vfs_games;
        if (stat("/games", &st_games) == 0 && st_games.st_dev != st_root.st_dev && statvfs("/games", &vfs_games) == 0) {
            unsigned long long tot = statvfs_bytes_clamped((unsigned long long)vfs_games.f_blocks, (unsigned long long)vfs_games.f_frsize);
            unsigned long long avail = statvfs_bytes_clamped((unsigned long long)vfs_games.f_bavail, (unsigned long long)vfs_games.f_frsize);
            if (avail > tot) avail = tot;
            have_games = 1;
            games_free = (long long)avail;
            games_total = (long long)tot;
            games_used_pct = tot > 0 ? (double)(tot - avail) * 100.0 / (double)tot : 0.0;
        }
    }

    double vol = -1.0, mic_vol = -1.0;
    int muted = 0, mic_muted = 0;
    read_wpctl_volume("@DEFAULT_AUDIO_SINK@", &vol, &muted, env);
    read_wpctl_volume("@DEFAULT_AUDIO_SOURCE@", &mic_vol, &mic_muted, env);

    char *dst = (char *)out_buf;
    size_t pos = 0;
    int w = snprintf(
        dst + pos, out_cap - pos,
        "{\"type\":\"status.update\",\"cpu\":%.1f,\"memory\":%.1f,"
        "\"memory_used_mib\":%.1f,\"memory_total_mib\":%.1f,"
        "\"load\":%.2f,\"load_5m\":%.2f,\"load_15m\":%.2f,"
        "\"net_rx\":%.0f,\"net_tx\":%.0f,"
        "\"disk_free\":%lld,\"disk_total\":%lld,\"disks\":[",
        cpu, mem_pct, mem_used_mib, mem_total_mib,
        load1, load5, load15, net_rx, net_tx,
        root_free, root_total
    );
    if (w < 0 || (size_t)w >= out_cap - pos) return -ENOSPC;
    pos += (size_t)w;

    if (have_root) {
        w = snprintf(dst + pos, out_cap - pos,
                     "{\"path\":\"/\",\"used_pct\":%.1f,\"free\":%lld,\"total\":%lld}",
                     root_used_pct, root_free, root_total);
        if (w < 0 || (size_t)w >= out_cap - pos) return -ENOSPC;
        pos += (size_t)w;
    }
    if (have_games) {
        w = snprintf(dst + pos, out_cap - pos,
                     "%s{\"path\":\"/games\",\"used_pct\":%.1f,\"free\":%lld,\"total\":%lld}",
                     have_root ? "," : "", games_used_pct, games_free, games_total);
        if (w < 0 || (size_t)w >= out_cap - pos) return -ENOSPC;
        pos += (size_t)w;
    }
    w = snprintf(dst + pos, out_cap - pos, "],\"mounts\":[");
    if (w < 0 || (size_t)w >= out_cap - pos) return -ENOSPC;
    pos += (size_t)w;
    if (have_root) {
        w = snprintf(dst + pos, out_cap - pos,
                     "{\"path\":\"/\",\"free\":%lld,\"total\":%lld}",
                     root_free, root_total);
        if (w < 0 || (size_t)w >= out_cap - pos) return -ENOSPC;
        pos += (size_t)w;
    }
    if (have_games) {
        w = snprintf(dst + pos, out_cap - pos,
                     "%s{\"path\":\"/games\",\"free\":%lld,\"total\":%lld}",
                     have_root ? "," : "", games_free, games_total);
        if (w < 0 || (size_t)w >= out_cap - pos) return -ENOSPC;
        pos += (size_t)w;
    }
    w = snprintf(
        dst + pos, out_cap - pos,
        "],\"volume\":%.2f,\"muted\":%s,\"volume_muted\":%s,"
        "\"mic_volume\":%.2f,\"mic_muted\":%s}",
        vol, muted ? "true" : "false", muted ? "true" : "false",
        mic_vol, mic_muted ? "true" : "false"
    );
    if (w < 0 || (size_t)w >= out_cap - pos) return -ENOSPC;
    pos += (size_t)w;
    return (int32_t)pos;
}

static int32_t sample_status_impl(
    uint8_t *out_buf,
    size_t out_cap,
    const ArteryChildEnvView *env
) {
    if (!out_buf || out_cap < 32) return -EINVAL;
    locale_t c_loc = newlocale(LC_NUMERIC_MASK, "C", (locale_t)0);
    locale_t prev_loc = (locale_t)0;
    if (c_loc != (locale_t)0) prev_loc = uselocale(c_loc);
    int32_t rc = sample_status_impl_c(out_buf, out_cap, env);
    if (c_loc != (locale_t)0) {
        uselocale(prev_loc);
        freelocale(c_loc);
    }
    return rc;
}

int32_t artery_sys_sample_status(uint8_t *out_buf, size_t out_cap) {
    if (!out_buf || out_cap < 32) return -EINVAL;
    ArteryChildEnvBuf env_buf;
    status_child_env_copy(&env_buf);
    ArteryChildEnvView env = child_env_view_from_buf(&env_buf);
    pthread_mutex_lock(&g_sample_mu);
    int32_t rc = sample_status_impl(out_buf, out_cap, &env);
    pthread_mutex_unlock(&g_sample_mu);
    return rc;
}

int32_t artery_sys_set_volume(const char *target, int32_t delta_pct, int32_t mute_toggle) {
    if (!target) return -EINVAL;
    const char *node = NULL;
    if (strcmp(target, "sink") == 0) {
        node = "@DEFAULT_AUDIO_SINK@";
    } else if (strcmp(target, "source") == 0 || strcmp(target, "mic") == 0) {
        node = "@DEFAULT_AUDIO_SOURCE@";
    } else {
        return -EINVAL;
    }
    ArteryChildEnvBuf env_buf;
    status_child_env_copy(&env_buf);
    ArteryChildEnvView env = child_env_view_from_buf(&env_buf);
    if (mute_toggle != 0) {
        const char *argv[] = { "wpctl", "set-mute", node, "toggle", NULL };
        return run_cmd_capture_timeout(argv, NULL, 0, 500, &env);
    }
    if (delta_pct != 0) {
        int64_t mag = delta_pct < 0 ? -(int64_t)delta_pct : (int64_t)delta_pct;
        if (mag > 100) mag = 100;
        char step[32];
        snprintf(step, sizeof(step), "%lld%%%c", (long long)mag, delta_pct > 0 ? '+' : '-');
        const char *argv[] = { "wpctl", "set-volume", "-l", "1.0", node, step, NULL };
        return run_cmd_capture_timeout(argv, NULL, 0, 500, &env);
    }
    return 0;
}

/* ---- Non-blocking serialized status & volume worker thread ---- */

#define ARTERY_STATUS_JSON_CAP 4096u
#define ARTERY_VOLUME_QUEUE_CAP 16u

typedef struct {
    char target[16];
    int32_t delta_pct;
    int32_t mute_toggle;
} ArteryVolumeJob;

typedef struct {
    pthread_mutex_t mu;
    pthread_cond_t cv;
    int started;
    int wake_fd;
    int sample_pending;
    ArteryVolumeJob vol_q[ARTERY_VOLUME_QUEUE_CAP];
    size_t vol_head;
    size_t vol_count;
    int has_result;
    size_t res_len;
    char res_json[ARTERY_STATUS_JSON_CAP];
    int has_cached;
    size_t cached_len;
    char cached_json[ARTERY_STATUS_JSON_CAP];
    ArteryChildEnvBuf child_env;
} ArteryStatusAsyncState;

static ArteryStatusAsyncState g_status_async = {
    .mu = PTHREAD_MUTEX_INITIALIZER,
    .cv = PTHREAD_COND_INITIALIZER,
    .started = 0,
    .wake_fd = -1,
    .sample_pending = 0,
    .vol_head = 0,
    .vol_count = 0,
    .has_result = 0,
    .res_len = 0,
    .has_cached = 0,
    .cached_len = 0,
};

static void status_child_env_copy(ArteryChildEnvBuf *out) {
    if (!out) return;
    pthread_mutex_lock(&g_status_async.mu);
    *out = g_status_async.child_env;
    pthread_mutex_unlock(&g_status_async.mu);
}

int32_t artery_sys_status_async_configure_env(
    const char *wayland_display,
    const char *ipc_socket,
    const char *xdg_current_desktop,
    const char *xdg_session_type,
    int32_t display_set,
    const char *display,
    const char *viewport_log
) {
    pthread_mutex_lock(&g_status_async.mu);
    child_env_buf_set(
        &g_status_async.child_env,
        wayland_display,
        ipc_socket,
        xdg_current_desktop,
        xdg_session_type,
        display_set,
        display,
        viewport_log
    );
    pthread_mutex_unlock(&g_status_async.mu);
    return 0;
}

static void *artery_status_worker_main(void *arg) {
    (void)arg;
    for (;;) {
        pthread_mutex_lock(&g_status_async.mu);
        while (g_status_async.vol_count == 0 && !g_status_async.sample_pending) {
            pthread_cond_wait(&g_status_async.cv, &g_status_async.mu);
        }

        if (g_status_async.vol_count > 0) {
            ArteryVolumeJob job = g_status_async.vol_q[g_status_async.vol_head];
            g_status_async.vol_head = (g_status_async.vol_head + 1u) % ARTERY_VOLUME_QUEUE_CAP;
            g_status_async.vol_count -= 1u;
            pthread_mutex_unlock(&g_status_async.mu);

            (void)artery_sys_set_volume(job.target, job.delta_pct, job.mute_toggle);
            continue;
        }

        g_status_async.sample_pending = 0;
        pthread_mutex_unlock(&g_status_async.mu);

        uint8_t buf[ARTERY_STATUS_JSON_CAP];
        int32_t n = artery_sys_sample_status(buf, sizeof(buf));
        if (n > 0 && (size_t)n <= ARTERY_STATUS_JSON_CAP) {
            pthread_mutex_lock(&g_status_async.mu);
            memcpy(g_status_async.res_json, buf, (size_t)n);
            g_status_async.res_len = (size_t)n;
            g_status_async.has_result = 1;
            memcpy(g_status_async.cached_json, buf, (size_t)n);
            g_status_async.cached_len = (size_t)n;
            g_status_async.has_cached = 1;
            if (g_status_async.wake_fd >= 0) {
                uint64_t one = 1u;
                ssize_t wr = write(g_status_async.wake_fd, &one, sizeof(one));
                (void)wr;
            }
            pthread_mutex_unlock(&g_status_async.mu);
        }
    }
    return NULL;
}

static int ensure_status_worker_locked(void) {
    if (g_status_async.started) {
        return 0;
    }
    pthread_t tid;
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    int trc = pthread_create(&tid, &attr, artery_status_worker_main, NULL);
    pthread_attr_destroy(&attr);
    if (trc != 0) {
        return -trc;
    }
    g_status_async.started = 1;
    return 0;
}

int32_t artery_sys_status_async_wake_fd(void) {
    pthread_mutex_lock(&g_status_async.mu);
    if (g_status_async.wake_fd < 0) {
        int efd = eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC);
        if (efd < 0) {
            int err = errno;
            pthread_mutex_unlock(&g_status_async.mu);
            return -err;
        }
        g_status_async.wake_fd = efd;
        if (g_status_async.has_result) {
            uint64_t one = 1u;
            ssize_t wr = write(efd, &one, sizeof(one));
            (void)wr;
        }
    }
    int32_t fd = (int32_t)g_status_async.wake_fd;
    pthread_mutex_unlock(&g_status_async.mu);
    return fd;
}

int32_t artery_sys_status_async_request(void) {
    pthread_mutex_lock(&g_status_async.mu);
    int rc = ensure_status_worker_locked();
    if (rc != 0) {
        pthread_mutex_unlock(&g_status_async.mu);
        return rc;
    }
    g_status_async.sample_pending = 1;
    pthread_cond_signal(&g_status_async.cv);
    pthread_mutex_unlock(&g_status_async.mu);
    return 0;
}

int32_t artery_sys_status_async_set_volume(
    const char *target,
    int32_t delta_pct,
    int32_t mute_toggle
) {
    if (!target) return -EINVAL;
    if (strcmp(target, "sink") != 0
        && strcmp(target, "source") != 0
        && strcmp(target, "mic") != 0) {
        return -EINVAL;
    }
    pthread_mutex_lock(&g_status_async.mu);
    int rc = ensure_status_worker_locked();
    if (rc != 0) {
        pthread_mutex_unlock(&g_status_async.mu);
        return rc;
    }
    if (g_status_async.vol_count > 0 && mute_toggle == 0) {
        size_t tail = (g_status_async.vol_head + g_status_async.vol_count - 1u) % ARTERY_VOLUME_QUEUE_CAP;
        if (g_status_async.vol_q[tail].mute_toggle == 0
            && strcmp(g_status_async.vol_q[tail].target, target) == 0) {
            int64_t sum = (int64_t)g_status_async.vol_q[tail].delta_pct + (int64_t)delta_pct;
            if (sum > 100) sum = 100;
            if (sum < -100) sum = -100;
            g_status_async.vol_q[tail].delta_pct = (int32_t)sum;
            g_status_async.sample_pending = 1;
            pthread_cond_signal(&g_status_async.cv);
            pthread_mutex_unlock(&g_status_async.mu);
            return 0;
        }
    }
    if (g_status_async.vol_count >= ARTERY_VOLUME_QUEUE_CAP) {
        g_status_async.vol_head = (g_status_async.vol_head + 1u) % ARTERY_VOLUME_QUEUE_CAP;
        g_status_async.vol_count -= 1u;
    }
    size_t idx = (g_status_async.vol_head + g_status_async.vol_count) % ARTERY_VOLUME_QUEUE_CAP;
    snprintf(g_status_async.vol_q[idx].target, sizeof(g_status_async.vol_q[idx].target), "%s", target);
    g_status_async.vol_q[idx].delta_pct = delta_pct;
    g_status_async.vol_q[idx].mute_toggle = mute_toggle;
    g_status_async.vol_count += 1u;
    g_status_async.sample_pending = 1;
    pthread_cond_signal(&g_status_async.cv);
    pthread_mutex_unlock(&g_status_async.mu);
    return 0;
}

int32_t artery_sys_status_async_poll(uint8_t *out_buf, size_t out_cap) {
    if (!out_buf || out_cap == 0) return -EINVAL;
    pthread_mutex_lock(&g_status_async.mu);
    if (!g_status_async.has_result) {
        if (g_status_async.wake_fd >= 0) {
            uint64_t v = 0;
            ssize_t rd = read(g_status_async.wake_fd, &v, sizeof(v));
            (void)rd;
        }
        pthread_mutex_unlock(&g_status_async.mu);
        return 0;
    }
    size_t n = g_status_async.res_len;
    if (n > out_cap) {
        pthread_mutex_unlock(&g_status_async.mu);
        return -ENOSPC;
    }
    memcpy(out_buf, g_status_async.res_json, n);
    g_status_async.has_result = 0;
    if (g_status_async.wake_fd >= 0) {
        uint64_t v = 0;
        ssize_t rd = read(g_status_async.wake_fd, &v, sizeof(v));
        (void)rd;
    }
    pthread_mutex_unlock(&g_status_async.mu);
    return (int32_t)n;
}

int32_t artery_sys_status_async_cached(uint8_t *out_buf, size_t out_cap) {
    if (!out_buf || out_cap == 0) return -EINVAL;
    pthread_mutex_lock(&g_status_async.mu);
    if (!g_status_async.has_cached) {
        pthread_mutex_unlock(&g_status_async.mu);
        return 0;
    }
    size_t n = g_status_async.cached_len;
    if (n > out_cap) {
        pthread_mutex_unlock(&g_status_async.mu);
        return -ENOSPC;
    }
    memcpy(out_buf, g_status_async.cached_json, n);
    pthread_mutex_unlock(&g_status_async.mu);
    return (int32_t)n;
}
