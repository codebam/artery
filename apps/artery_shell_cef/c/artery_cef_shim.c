/* SPDX-License-Identifier: MIT
 *
 * Pure C11 CEF CAPI wrapper for artery_shell_cef.
 *
 * When CEF_PATH is provided (so "include/capi/cef_app_capi.h" is on the
 * include path): executes cef_api_hash + cef_execute_process first, then runs
 * a frameless resizable Views Wayland window with a DevTools message observer
 * and renderer-crash recovery.
 *
 * When CEF_PATH is unset: compiles cleanly as a stub fallback with zero warnings
 * so the package builds and runs all Blood state-machine tests in seconds.
 */
#include <errno.h>
#include <poll.h>
#include <stdatomic.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/types.h>

typedef void (*ArteryCefDevToolsCb)(void *user, const uint8_t *msg, size_t len);
typedef void (*ArteryCefRenderCrashCb)(void *user, int status, int error_code);
typedef void (*ArteryCefWindowClosedCb)(void *user);

/* IPC bridge state shared with the Blood callbacks on the UI thread. */
static int artery_cef_ipc_fd = -1;
static int artery_cef_exit_code = 0;

void artery_cef_set_ipc_fd(int fd)
{
    artery_cef_ipc_fd = fd;
    artery_cef_exit_code = 0;
}

static void artery_cef_write_ipc_line(const uint8_t *data, size_t len)
{
    int fd = artery_cef_ipc_fd;
    if (fd < 0 || (data == NULL && len > 0)) {
        return;
    }
    size_t off = 0;
    while (off < len) {
        ssize_t n = send(fd, data + off, len - off, MSG_NOSIGNAL);
        if (n > 0) {
            off += (size_t)n;
            continue;
        }
        if (n < 0 && errno == EINTR) {
            continue;
        }
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            struct pollfd pfd = { fd, POLLOUT, 0 };
            if (poll(&pfd, 1, 50) > 0) {
                continue;
            }
        }
        return;
    }
    uint8_t nl = (uint8_t)'\n';
    (void)send(fd, &nl, 1, MSG_NOSIGNAL);
}

void artery_cef_forward_devtools(const uint8_t *msg, size_t len)
{
    if (len == 0) {
        return;
    }
    artery_cef_write_ipc_line(msg, len);
}

#if __has_include("include/capi/cef_app_capi.h")
#define ARTERY_HAS_CEF 1
#endif

int artery_cef_available(void)
{
#ifdef ARTERY_HAS_CEF
    return 1;
#else
    return 0;
#endif
}

#ifdef ARTERY_HAS_CEF

#include "include/capi/cef_app_capi.h"
#include "include/capi/cef_browser_capi.h"
#include "include/capi/cef_client_capi.h"
#include "include/capi/cef_devtools_message_observer_capi.h"
#include "include/capi/cef_request_handler_capi.h"
#include "include/capi/views/cef_browser_view_capi.h"
#include "include/capi/views/cef_window_capi.h"
#include "include/cef_api_hash.h"
#include "include/cef_version.h"

typedef struct {
    cef_dev_tools_message_observer_t base;
    _Atomic int ref_count;
    void *user;
    ArteryCefDevToolsCb on_message;
} ArteryCefObserver;

typedef struct {
    cef_request_handler_t base;
    _Atomic int ref_count;
    void *user;
    ArteryCefRenderCrashCb on_crash;
} ArteryCefRequestHandler;

typedef struct {
    cef_client_t base;
    _Atomic int ref_count;
    ArteryCefRequestHandler *request_handler;
} ArteryCefClient;

typedef struct {
    cef_window_delegate_t base;
    _Atomic int ref_count;
    cef_browser_view_t *browser_view;
    int transparent;
    void *user;
    ArteryCefDevToolsCb on_devtools;
    ArteryCefWindowClosedCb on_closed;
    cef_registration_t *observer_reg;
    cef_browser_t *browser;
} ArteryCefWindowDelegate;

typedef struct {
    cef_browser_process_handler_t base;
    _Atomic int ref_count;
    const char *url;
    int transparent;
    void *user;
    ArteryCefDevToolsCb on_devtools;
    ArteryCefRenderCrashCb on_crash;
    ArteryCefWindowClosedCb on_closed;
} ArteryCefBph;

typedef struct {
    cef_app_t base;
    _Atomic int ref_count;
    ArteryCefBph *bph;
} ArteryCefApp;

static void CEF_CALLBACK observer_add_ref(cef_base_ref_counted_t *self)
{
    atomic_fetch_add(&((ArteryCefObserver *)self)->ref_count, 1);
}

static int CEF_CALLBACK observer_release(cef_base_ref_counted_t *self)
{
    ArteryCefObserver *o = (ArteryCefObserver *)self;
    if (atomic_fetch_sub(&o->ref_count, 1) == 1) {
        free(o);
        return 1;
    }
    return 0;
}

static int CEF_CALLBACK observer_has_one_ref(cef_base_ref_counted_t *self)
{
    return atomic_load(&((ArteryCefObserver *)self)->ref_count) == 1;
}

static int CEF_CALLBACK observer_has_at_least_one_ref(cef_base_ref_counted_t *self)
{
    return atomic_load(&((ArteryCefObserver *)self)->ref_count) >= 1;
}

static int CEF_CALLBACK observer_on_devtools_message(
    cef_dev_tools_message_observer_t *self,
    cef_browser_t *browser,
    const void *message,
    size_t message_size)
{
    (void)browser;
    ArteryCefObserver *o = (ArteryCefObserver *)self;
    if (o->on_message != NULL && message != NULL && message_size > 0) {
        o->on_message(o->user, (const uint8_t *)message, message_size);
    }
    return 0;
}

static void CEF_CALLBACK req_add_ref(cef_base_ref_counted_t *self)
{
    atomic_fetch_add(&((ArteryCefRequestHandler *)self)->ref_count, 1);
}

static int CEF_CALLBACK req_release(cef_base_ref_counted_t *self)
{
    ArteryCefRequestHandler *h = (ArteryCefRequestHandler *)self;
    if (atomic_fetch_sub(&h->ref_count, 1) == 1) {
        free(h);
        return 1;
    }
    return 0;
}

static int CEF_CALLBACK req_has_one_ref(cef_base_ref_counted_t *self)
{
    return atomic_load(&((ArteryCefRequestHandler *)self)->ref_count) == 1;
}

static int CEF_CALLBACK req_has_at_least_one_ref(cef_base_ref_counted_t *self)
{
    return atomic_load(&((ArteryCefRequestHandler *)self)->ref_count) >= 1;
}

static void CEF_CALLBACK req_on_render_terminated(
    cef_request_handler_t *self,
    cef_browser_t *browser,
    cef_termination_status_t status,
    int error_code,
    const cef_string_t *error_string)
{
    (void)browser;
    (void)error_string;
    ArteryCefRequestHandler *h = (ArteryCefRequestHandler *)self;
    if (h->on_crash != NULL) {
        h->on_crash(h->user, (int)status, error_code);
    }
}

static void CEF_CALLBACK client_add_ref(cef_base_ref_counted_t *self)
{
    atomic_fetch_add(&((ArteryCefClient *)self)->ref_count, 1);
}

static int CEF_CALLBACK client_release(cef_base_ref_counted_t *self)
{
    ArteryCefClient *c = (ArteryCefClient *)self;
    if (atomic_fetch_sub(&c->ref_count, 1) == 1) {
        if (c->request_handler != NULL) {
            c->request_handler->base.base.release(&c->request_handler->base.base);
        }
        free(c);
        return 1;
    }
    return 0;
}

static int CEF_CALLBACK client_has_one_ref(cef_base_ref_counted_t *self)
{
    return atomic_load(&((ArteryCefClient *)self)->ref_count) == 1;
}

static int CEF_CALLBACK client_has_at_least_one_ref(cef_base_ref_counted_t *self)
{
    return atomic_load(&((ArteryCefClient *)self)->ref_count) >= 1;
}

static cef_request_handler_t *CEF_CALLBACK client_get_request_handler(cef_client_t *self)
{
    ArteryCefClient *c = (ArteryCefClient *)self;
    if (c->request_handler != NULL) {
        c->request_handler->base.base.add_ref(&c->request_handler->base.base);
        return &c->request_handler->base;
    }
    return NULL;
}

static void CEF_CALLBACK win_add_ref(cef_base_ref_counted_t *self)
{
    atomic_fetch_add(&((ArteryCefWindowDelegate *)self)->ref_count, 1);
}

static int CEF_CALLBACK win_release(cef_base_ref_counted_t *self)
{
    ArteryCefWindowDelegate *w = (ArteryCefWindowDelegate *)self;
    if (atomic_fetch_sub(&w->ref_count, 1) == 1) {
        if (w->observer_reg != NULL) {
            w->observer_reg->base.release(&w->observer_reg->base);
        }
        if (w->browser != NULL) {
            w->browser->base.release(&w->browser->base);
        }
        if (w->browser_view != NULL) {
            w->browser_view->base.base.release(&w->browser_view->base.base);
        }
        free(w);
        return 1;
    }
    return 0;
}

static int CEF_CALLBACK win_has_one_ref(cef_base_ref_counted_t *self)
{
    return atomic_load(&((ArteryCefWindowDelegate *)self)->ref_count) == 1;
}

static int CEF_CALLBACK win_has_at_least_one_ref(cef_base_ref_counted_t *self)
{
    return atomic_load(&((ArteryCefWindowDelegate *)self)->ref_count) >= 1;
}

static int CEF_CALLBACK win_is_frameless(cef_window_delegate_t *self, cef_window_t *window)
{
    (void)self; (void)window;
    return 1;
}

static int CEF_CALLBACK win_can_resize(cef_window_delegate_t *self, cef_window_t *window)
{
    (void)self; (void)window;
    return 1;
}

static int CEF_CALLBACK win_can_maximize(cef_window_delegate_t *self, cef_window_t *window)
{
    (void)self; (void)window;
    return 0;
}

static int CEF_CALLBACK win_can_minimize(cef_window_delegate_t *self, cef_window_t *window)
{
    (void)self; (void)window;
    return 0;
}

static int CEF_CALLBACK win_can_close(cef_window_delegate_t *self, cef_window_t *window)
{
    (void)self; (void)window;
    return 1;
}

static void CEF_CALLBACK win_on_created(cef_window_delegate_t *self, cef_window_t *window)
{
    ArteryCefWindowDelegate *w = (ArteryCefWindowDelegate *)self;
    if (window == NULL || w->browser_view == NULL) {
        return;
    }
    cef_view_t *child = (cef_view_t *)w->browser_view;
    if (w->transparent) {
        child->set_background_color(child, 0);
        window->base.base.set_background_color(&window->base.base, 0);
    }
    child->base.add_ref(&child->base);
    window->base.add_child_view(&window->base, child);
    window->show(window);
    window->set_fullscreen(window, 1);

    w->browser = w->browser_view->get_browser(w->browser_view);
    if (w->browser != NULL) {
        cef_browser_host_t *host = w->browser->get_host(w->browser);
        if (host != NULL) {
            ArteryCefObserver *obs = (ArteryCefObserver *)calloc(1, sizeof(*obs));
            if (obs != NULL) {
                obs->base.base.size = sizeof(cef_dev_tools_message_observer_t);
                obs->base.base.add_ref = observer_add_ref;
                obs->base.base.release = observer_release;
                obs->base.base.has_one_ref = observer_has_one_ref;
                obs->base.base.has_at_least_one_ref = observer_has_at_least_one_ref;
                obs->base.on_dev_tools_message = observer_on_devtools_message;
                obs->ref_count = 1;
                obs->user = w->user;
                obs->on_message = w->on_devtools;
                w->observer_reg = host->add_dev_tools_message_observer(host, &obs->base);
                obs->base.base.release(&obs->base.base);
            }
            host->base.release(&host->base);
        }
    }
}

static void CEF_CALLBACK win_on_destroyed(cef_window_delegate_t *self, cef_window_t *window)
{
    (void)window;
    ArteryCefWindowDelegate *w = (ArteryCefWindowDelegate *)self;
    if (w->on_closed != NULL) {
        w->on_closed(w->user);
    }
    cef_quit_message_loop();
}

static void CEF_CALLBACK bph_add_ref(cef_base_ref_counted_t *self)
{
    atomic_fetch_add(&((ArteryCefBph *)self)->ref_count, 1);
}

static int CEF_CALLBACK bph_release(cef_base_ref_counted_t *self)
{
    ArteryCefBph *b = (ArteryCefBph *)self;
    if (atomic_fetch_sub(&b->ref_count, 1) == 1) {
        free(b);
        return 1;
    }
    return 0;
}

static int CEF_CALLBACK bph_has_one_ref(cef_base_ref_counted_t *self)
{
    return atomic_load(&((ArteryCefBph *)self)->ref_count) == 1;
}

static int CEF_CALLBACK bph_has_at_least_one_ref(cef_base_ref_counted_t *self)
{
    return atomic_load(&((ArteryCefBph *)self)->ref_count) >= 1;
}

static void CEF_CALLBACK bph_on_context_initialized(cef_browser_process_handler_t *self)
{
    ArteryCefBph *b = (ArteryCefBph *)self;
    cef_browser_settings_t bs;
    memset(&bs, 0, sizeof(bs));
    bs.size = sizeof(bs);
    if (b->transparent) {
        bs.background_color = 0;
    }

    ArteryCefRequestHandler *rh = (ArteryCefRequestHandler *)calloc(1, sizeof(*rh));
    ArteryCefClient *client = (ArteryCefClient *)calloc(1, sizeof(*client));
    if (rh == NULL || client == NULL) {
        free(rh);
        free(client);
        return;
    }
    rh->base.base.size = sizeof(cef_request_handler_t);
    rh->base.base.add_ref = req_add_ref;
    rh->base.base.release = req_release;
    rh->base.base.has_one_ref = req_has_one_ref;
    rh->base.base.has_at_least_one_ref = req_has_at_least_one_ref;
    rh->base.on_render_process_terminated = req_on_render_terminated;
    rh->ref_count = 1;
    rh->user = b->user;
    rh->on_crash = b->on_crash;

    client->base.base.size = sizeof(cef_client_t);
    client->base.base.add_ref = client_add_ref;
    client->base.base.release = client_release;
    client->base.base.has_one_ref = client_has_one_ref;
    client->base.base.has_at_least_one_ref = client_has_at_least_one_ref;
    client->base.get_request_handler = client_get_request_handler;
    client->ref_count = 1;
    client->request_handler = rh;

    cef_string_t url_str;
    memset(&url_str, 0, sizeof(url_str));
    if (b->url == NULL || b->url[0] == '\0' ||
        !cef_string_from_utf8(b->url, strlen(b->url), &url_str)) {
        fprintf(stderr, "artery_cef_shim: failed to convert browser URL from UTF-8\n");
        cef_string_clear(&url_str);
        client->base.base.release(&client->base.base);
        return;
    }
    cef_browser_view_t *view = cef_browser_view_create(&client->base, &url_str, &bs, NULL, NULL, NULL);
    cef_string_clear(&url_str);
    if (view == NULL) {
        /* client owns rh; client_release drops both references. */
        client->base.base.release(&client->base.base);
        return;
    }

    ArteryCefWindowDelegate *wd = (ArteryCefWindowDelegate *)calloc(1, sizeof(*wd));
    if (wd == NULL) {
        view->base.base.release(&view->base.base);
        client->base.base.release(&client->base.base);
        return;
    }
    wd->base.base.base.base.size = sizeof(cef_window_delegate_t);
    wd->base.base.base.base.add_ref = win_add_ref;
    wd->base.base.base.base.release = win_release;
    wd->base.base.base.base.has_one_ref = win_has_one_ref;
    wd->base.base.base.base.has_at_least_one_ref = win_has_at_least_one_ref;
    wd->base.can_resize = win_can_resize;
    wd->base.is_frameless = win_is_frameless;
    wd->base.can_maximize = win_can_maximize;
    wd->base.can_minimize = win_can_minimize;
    wd->base.can_close = win_can_close;
    wd->base.on_window_created = win_on_created;
    wd->base.on_window_destroyed = win_on_destroyed;
    wd->ref_count = 1;
    wd->browser_view = view;
    wd->transparent = b->transparent;
    wd->user = b->user;
    wd->on_devtools = b->on_devtools;
    wd->on_closed = b->on_closed;

    cef_window_t *win = cef_window_create_top_level(&wd->base);
    if (win != NULL) {
        win->base.base.base.release(&win->base.base.base);
    }
    wd->base.base.base.base.release(&wd->base.base.base.base);
    client->base.base.release(&client->base.base);
}

static void CEF_CALLBACK app_add_ref(cef_base_ref_counted_t *self)
{
    atomic_fetch_add(&((ArteryCefApp *)self)->ref_count, 1);
}

static int CEF_CALLBACK app_release(cef_base_ref_counted_t *self)
{
    ArteryCefApp *a = (ArteryCefApp *)self;
    if (atomic_fetch_sub(&a->ref_count, 1) == 1) {
        if (a->bph != NULL) {
            a->bph->base.base.release(&a->bph->base.base);
        }
        free(a);
        return 1;
    }
    return 0;
}

static int CEF_CALLBACK app_has_one_ref(cef_base_ref_counted_t *self)
{
    return atomic_load(&((ArteryCefApp *)self)->ref_count) == 1;
}

static int CEF_CALLBACK app_has_at_least_one_ref(cef_base_ref_counted_t *self)
{
    return atomic_load(&((ArteryCefApp *)self)->ref_count) >= 1;
}

static cef_browser_process_handler_t *CEF_CALLBACK app_get_bph(cef_app_t *self)
{
    ArteryCefApp *a = (ArteryCefApp *)self;
    if (a->bph != NULL) {
        a->bph->base.base.add_ref(&a->bph->base.base);
        return &a->bph->base;
    }
    return NULL;
}

static int artery_cef_check_api_abi(void)
{
    const char *hash = cef_api_hash(CEF_API_VERSION, 0);
    if (hash == NULL || strcmp(hash, CEF_API_HASH_PLATFORM) != 0) {
        fprintf(stderr,
                "artery_cef_shim: CEF API hash mismatch (expected %s, got %s); refusing ABI-incompatible libcef\n",
                CEF_API_HASH_PLATFORM,
                hash != NULL ? hash : "(null)");
        return -EPROTONOSUPPORT;
    }
    return 0;
}

static int artery_cef_validate_main_args(int argc, char **argv)
{
    if (argc < 0) {
        return -EINVAL;
    }
    if (argc > 0 && argv == NULL) {
        return -EINVAL;
    }
    for (int i = 0; i < argc; i++) {
        if (argv[i] == NULL) {
            return -EINVAL;
        }
    }
    return 0;
}

static int artery_cef_no_sandbox_opt_in(int argc, char **argv)
{
    const char *env = getenv("VIEWPORT_CEF_NO_SANDBOX");
    if (env != NULL && env[0] != '\0' && strcmp(env, "0") != 0) {
        return 1;
    }
    if (argv != NULL) {
        for (int i = 0; i < argc; i++) {
            if (strcmp(argv[i], "--no-sandbox") == 0) {
                return 1;
            }
        }
    }
    return 0;
}

int artery_cef_execute_process(int argc, char **argv)
{
    int arc_rc = artery_cef_validate_main_args(argc, argv);
    if (arc_rc != 0) {
        return arc_rc;
    }
    int abi_rc = artery_cef_check_api_abi();
    if (abi_rc != 0) {
        return abi_rc;
    }
    cef_main_args_t args;
    args.argc = argc;
    args.argv = argv;
    return cef_execute_process(&args, NULL, NULL);
}

int artery_cef_run(
    int argc,
    char **argv,
    const char *url,
    const char *cache_dir,
    int transparent,
    void *user,
    ArteryCefDevToolsCb on_devtools,
    ArteryCefRenderCrashCb on_crash,
    ArteryCefWindowClosedCb on_closed)
{
    if (url == NULL || url[0] == '\0' || cache_dir == NULL || cache_dir[0] == '\0') {
        return -EINVAL;
    }
    int arc_rc = artery_cef_validate_main_args(argc, argv);
    if (arc_rc != 0) {
        return arc_rc;
    }
    int abi_rc = artery_cef_check_api_abi();
    if (abi_rc != 0) {
        return abi_rc;
    }

    ArteryCefBph *bph = (ArteryCefBph *)calloc(1, sizeof(*bph));
    ArteryCefApp *app = (ArteryCefApp *)calloc(1, sizeof(*app));
    if (bph == NULL || app == NULL) {
        free(bph);
        free(app);
        return -ENOMEM;
    }
    bph->base.base.size = sizeof(cef_browser_process_handler_t);
    bph->base.base.add_ref = bph_add_ref;
    bph->base.base.release = bph_release;
    bph->base.base.has_one_ref = bph_has_one_ref;
    bph->base.base.has_at_least_one_ref = bph_has_at_least_one_ref;
    bph->base.on_context_initialized = bph_on_context_initialized;
    bph->ref_count = 1;
    bph->url = url;
    bph->transparent = transparent;
    bph->user = user;
    bph->on_devtools = on_devtools;
    bph->on_crash = on_crash;
    bph->on_closed = on_closed;

    app->base.base.size = sizeof(cef_app_t);
    app->base.base.add_ref = app_add_ref;
    app->base.base.release = app_release;
    app->base.base.has_one_ref = app_has_one_ref;
    app->base.base.has_at_least_one_ref = app_has_at_least_one_ref;
    app->base.get_browser_process_handler = app_get_bph;
    app->ref_count = 1;
    app->bph = bph;

    cef_main_args_t args;
    args.argc = argc;
    args.argv = argv;

    cef_settings_t settings;
    memset(&settings, 0, sizeof(settings));
    settings.size = sizeof(settings);
    /* Sandbox stays enabled unless explicitly opted out via VIEWPORT_CEF_NO_SANDBOX=1
     * or an explicit --no-sandbox entry in argv. */
    settings.no_sandbox = artery_cef_no_sandbox_opt_in(argc, argv);
    if (!cef_string_from_utf8(cache_dir, strlen(cache_dir), &settings.root_cache_path)) {
        fprintf(stderr, "artery_cef_shim: failed to convert root_cache_path from UTF-8\n");
        cef_string_clear(&settings.root_cache_path);
        app->base.base.release(&app->base.base);
        return -EINVAL;
    }
    if (!cef_string_from_utf8(cache_dir, strlen(cache_dir), &settings.cache_path)) {
        fprintf(stderr, "artery_cef_shim: failed to convert cache_path from UTF-8\n");
        cef_string_clear(&settings.root_cache_path);
        cef_string_clear(&settings.cache_path);
        app->base.base.release(&app->base.base);
        return -EINVAL;
    }

    int ok = cef_initialize(&args, &settings, &app->base, NULL);
    cef_string_clear(&settings.root_cache_path);
    cef_string_clear(&settings.cache_path);
    if (!ok) {
        /* app owns bph; app_release drops both references. */
        app->base.base.release(&app->base.base);
        return -EIO;
    }

    cef_run_message_loop();
    cef_shutdown();
    app->base.base.release(&app->base.base);
    int exit_code = artery_cef_exit_code;
    artery_cef_ipc_fd = -1;
    return exit_code;
}

void artery_cef_report_crash(int status, int error_code)
{
    (void)status;
    (void)error_code;
    artery_cef_exit_code = 1;
    cef_quit_message_loop();
}

void artery_cef_report_closed(void)
{
    cef_quit_message_loop();
}

#else /* !ARTERY_HAS_CEF: clean stub fallback */

void artery_cef_report_crash(int status, int error_code)
{
    (void)status;
    (void)error_code;
    artery_cef_exit_code = 1;
}

void artery_cef_report_closed(void)
{
}

int artery_cef_execute_process(int argc, char **argv)
{
    (void)argc;
    (void)argv;
    return -1;
}

int artery_cef_run(
    int argc,
    char **argv,
    const char *url,
    const char *cache_dir,
    int transparent,
    void *user,
    ArteryCefDevToolsCb on_devtools,
    ArteryCefRenderCrashCb on_crash,
    ArteryCefWindowClosedCb on_closed)
{
    (void)argc;
    (void)argv;
    (void)url;
    (void)cache_dir;
    (void)transparent;
    (void)user;
    (void)on_devtools;
    (void)on_crash;
    (void)on_closed;
    return -ENOSYS;
}

#endif /* ARTERY_HAS_CEF */
