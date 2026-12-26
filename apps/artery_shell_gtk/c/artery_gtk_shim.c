/* SPDX-License-Identifier: MIT
 *
 * GTK4 + WebKitGTK 6.0 wrapper for artery_shell_gtk.
 *
 * Compiled with GTK4 and WebKitGTK 6.0 headers present: drives a real
 * GtkApplicationWindow + WebKitWebView with UserContentManager "viewport"
 * handler, SUBFRAME_GUARD user script, transparent CSS when
 * VIEWPORT_SHELL_TRANSPARENT is set, Showing { Shell, Fallback, ErrorPage }
 * recovery, a GLib GSource unix-fd watch on ipc_fd pumping compositor events
 * and outbound JS messages in both directions, and exit codes 87
 * (RETRY_WITHOUT_DMABUF) / 88 (DEGRADED_EXHAUSTED).
 *
 * Without GTK4/WebKitGTK headers: compiles cleanly as a stub returning -1
 * (ENOSYS) so pure-Blood state machine tests run without GUI dependencies.
 */
#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#endif

#include <errno.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#define ARTERY_GTK_APP_ID "dev.viewport.shell"
#define ARTERY_GTK_FALLBACK_URI "file:///fallback.html"
#define ARTERY_GTK_EXIT_RETRY_WITHOUT_DMABUF 87
#define ARTERY_GTK_EXIT_DEGRADED_EXHAUSTED 88

#define ARTERY_GTK_CRASH_LIMIT 3
#define ARTERY_GTK_DEGRADED_RELOAD_LIMIT 5

#if __has_include(<gtk/gtk.h>) && __has_include(<webkit/webkit.h>)
#define ARTERY_HAS_WEBKITGTK 1
#endif

int artery_gtk_available(void)
{
#ifdef ARTERY_HAS_WEBKITGTK
    return 1;
#else
    return 0;
#endif
}

typedef void (*ArteryGtkMessageCb)(uint64_t user, const char *json);
typedef int (*ArteryGtkOriginAllowedCb)(uint64_t user, const char *uri);

static bool artery_gtk_match_port_tail(const char *p)
{
    if (*p != ':') {
        return false;
    }
    p++;
    if (*p < '0' || *p > '9') {
        return false;
    }
    while (*p >= '0' && *p <= '9') {
        p++;
    }
    return *p == '\0' || *p == '/' || *p == '?' || *p == '#';
}

static bool artery_gtk_match_loopback_http(const char *uri)
{
    static const char *const prefixes[] = {
        "http://127.0.0.1",
        "http://localhost",
        "http://[::1]",
    };
    for (size_t i = 0; i < sizeof(prefixes) / sizeof(prefixes[0]); i++) {
        const char *prefix = prefixes[i];
        size_t len = strlen(prefix);
        if (strncmp(uri, prefix, len) == 0) {
            char next = uri[len];
            if (next == '\0' || next == '/' || next == '?' || next == '#') {
                return true;
            }
            if (next == ':' && artery_gtk_match_port_tail(uri + len)) {
                return true;
            }
        }
    }
    return false;
}

static bool artery_gtk_match_file_uri(const char *uri)
{
    if (strncmp(uri, "file://", 7) != 0) {
        return false;
    }
    const char *auth = uri + 7;
    size_t alen = 0;
    while (auth[alen] != '\0' && auth[alen] != '/' &&
           auth[alen] != '?' && auth[alen] != '#') {
        alen++;
    }
    if (alen == 0) {
        return true;
    }
    return (alen == 9 && strncmp(auth, "localhost", 9) == 0) ||
           (alen == 9 && strncmp(auth, "127.0.0.1", 9) == 0) ||
           (alen == 5 && strncmp(auth, "[::1]", 5) == 0);
}

int artery_gtk_fallback_origin_allowed(const char *uri)
{
    if (uri == NULL) {
        return 0;
    }
    return (artery_gtk_match_file_uri(uri) ||
            artery_gtk_match_loopback_http(uri)) ? 1 : 0;
}

#ifdef ARTERY_HAS_WEBKITGTK

#include <gtk/gtk.h>
#include <webkit/webkit.h>
#include <glib-unix.h>
#include <sys/socket.h>

typedef enum {
    ARTERY_SHOWING_SHELL = 0,
    ARTERY_SHOWING_FALLBACK = 1,
    ARTERY_SHOWING_ERROR_PAGE = 2,
} ArteryShowing;

typedef struct {
    bool active;
    bool again;
} ArteryGtkDrain;

typedef struct {
    const char *shell_url;
    const char *subframe_guard_js;
    const char *fallback_html;
    int transparent;
    int inspector;
    int degraded;
    int exit_code;
    int has_exit_code;
    int closing;
    ArteryShowing showing;
    uint32_t crashes;
    uint32_t died;
    uint32_t slow_reloads;
    gint64 last_death_us;
    guint pending_reload_id;
    int origin_allowed;
    int has_uri;
    GtkApplication *app;
    WebKitWebView *view;
    GtkCssProvider *css;
    GdkDisplay *css_display;
    uint64_t user;
    ArteryGtkMessageCb on_message;
    ArteryGtkOriginAllowedCb check_origin;
    int ipc_fd;
    int width;
    int height;
    int loaded;
    GSource *ipc_source;
    GSource *out_source;
    char *in_buf;
    size_t in_len;
    size_t in_cap;
    char *out_buf;
    size_t out_len;
    size_t out_cap;
    GQueue *pending_events;
    ArteryGtkDrain drain;
} ArteryGtkShell;

#define ARTERY_GTK_IPC_MAX_LINE (64u * 1024u * 1024u)
#define ARTERY_GTK_MAX_QUEUED_EVENTS 512u
#define ARTERY_GTK_MAX_OUTBOUND (4u * 1024u * 1024u)

/* Blood @export entry points in main.blood. */
extern int32_t artery_gtk_ipc_line_kind(const char *line);
extern int32_t artery_gtk_deliver_event(const char *line);
extern void artery_gtk_drain_init(ArteryGtkDrain *d);
extern int32_t artery_gtk_drain_claim(ArteryGtkDrain *d);
extern int32_t artery_gtk_drain_finish(ArteryGtkDrain *d);
extern int32_t artery_gtk_live_must_queue(int32_t loaded, const ArteryGtkDrain *d, uint64_t queue_len);
extern int32_t artery_gtk_reload_in_place(int32_t loaded, int32_t origin_allowed);

static ArteryGtkShell *g_active_shell = NULL;

static void cancel_pending_reload(ArteryGtkShell *s)
{
    if (s->pending_reload_id != 0) {
        g_source_remove(s->pending_reload_id);
        s->pending_reload_id = 0;
    }
}

static void stop_ipc_loop(ArteryGtkShell *s, int exit_code)
{
    if (s->closing) {
        return;
    }
    s->closing = 1;
    s->exit_code = exit_code;
    s->has_exit_code = 1;
    if (s->app != NULL) {
        g_application_quit(G_APPLICATION(s->app));
    }
}

static gboolean flush_outbound_c(ArteryGtkShell *s)
{
    while (s->out_len > 0) {
        ssize_t n = send(s->ipc_fd, s->out_buf, s->out_len, MSG_NOSIGNAL);
        if (n > 0) {
            size_t written = (size_t)n;
            if (written < s->out_len) {
                memmove(s->out_buf, s->out_buf + written, s->out_len - written);
            }
            s->out_len -= written;
            continue;
        }
        if (n < 0 && errno == EINTR) {
            continue;
        }
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            return true;
        }
        return false;
    }
    return true;
}

static gboolean on_out_fd_cb(gint fd, GIOCondition condition, gpointer user_data)
{
    (void)fd;
    (void)condition;
    ArteryGtkShell *s = (ArteryGtkShell *)user_data;
    if (!flush_outbound_c(s)) {
        stop_ipc_loop(s, 1);
        return G_SOURCE_REMOVE;
    }
    if (s->out_len == 0 && s->out_source != NULL) {
        g_source_destroy(s->out_source);
        g_source_unref(s->out_source);
        s->out_source = NULL;
    }
    return G_SOURCE_CONTINUE;
}

static void ensure_out_source(ArteryGtkShell *s)
{
    if (s->out_len == 0) {
        if (s->out_source != NULL) {
            g_source_destroy(s->out_source);
            g_source_unref(s->out_source);
            s->out_source = NULL;
        }
        return;
    }
    if (s->out_source == NULL) {
        s->out_source = g_unix_fd_source_new(s->ipc_fd, G_IO_OUT);
        g_source_set_callback(s->out_source, G_SOURCE_FUNC(on_out_fd_cb), s, NULL);
        g_source_attach(s->out_source, NULL);
    }
}

int artery_gtk_queue_outbound(int fd, const char *json)
{
    ArteryGtkShell *s = g_active_shell;
    if (s == NULL || json == NULL || fd < 0 || s->ipc_fd != fd) {
        return -1;
    }
    size_t len = strlen(json);
    if (len > ARTERY_GTK_MAX_OUTBOUND ||
        s->out_len > ARTERY_GTK_MAX_OUTBOUND - len - 1u) {
        stop_ipc_loop(s, 1);
        return -1;
    }
    size_t need = s->out_len + len + 1u;
    if (need > s->out_cap) {
        size_t cap = s->out_cap != 0 ? s->out_cap : 8192u;
        while (cap < need) {
            cap *= 2u;
        }
        char *nb = (char *)realloc(s->out_buf, cap);
        if (nb == NULL) {
            stop_ipc_loop(s, 1);
            return -1;
        }
        s->out_buf = nb;
        s->out_cap = cap;
    }
    memcpy(s->out_buf + s->out_len, json, len);
    s->out_buf[s->out_len + len] = '\n';
    s->out_len = need;
    if (!flush_outbound_c(s)) {
        stop_ipc_loop(s, 1);
        return -1;
    }
    ensure_out_source(s);
    return 0;
}

int artery_gtk_eval_script(const char *script)
{
    ArteryGtkShell *s = g_active_shell;
    if (s == NULL || s->view == NULL || script == NULL) {
        return -1;
    }
    webkit_web_view_evaluate_javascript(s->view, script, -1, NULL, NULL, NULL, NULL, NULL);
    return 0;
}

static void remove_css_provider(ArteryGtkShell *s)
{
    if (s->css != NULL) {
        if (s->css_display != NULL) {
            gtk_style_context_remove_provider_for_display(
                s->css_display, GTK_STYLE_PROVIDER(s->css));
            s->css_display = NULL;
        }
        g_object_unref(s->css);
        s->css = NULL;
    }
}

static void apply_shell_reload(ArteryGtkShell *s, int bypass_cache)
{
    s->loaded = 0;
    if (s->view == NULL) {
        return;
    }
    if (s->showing == ARTERY_SHOWING_FALLBACK) {
        s->origin_allowed = 0;
        webkit_web_view_load_html(s->view,
            s->fallback_html != NULL ? s->fallback_html : "",
            ARTERY_GTK_FALLBACK_URI);
        return;
    }
    if (s->showing == ARTERY_SHOWING_SHELL && s->origin_allowed) {
        if (bypass_cache) {
            webkit_web_view_reload_bypass_cache(s->view);
        } else {
            webkit_web_view_reload(s->view);
        }
        return;
    }
    s->showing = ARTERY_SHOWING_SHELL;
    webkit_web_view_load_uri(s->view, s->shell_url);
}

static void apply_compositor_reload(ArteryGtkShell *s)
{
    int in_place = artery_gtk_reload_in_place(s->loaded, s->origin_allowed);
    s->loaded = 0;
    if (s->view == NULL) {
        return;
    }
    if (in_place && s->showing == ARTERY_SHOWING_SHELL) {
        webkit_web_view_reload_bypass_cache(s->view);
    } else {
        s->showing = ARTERY_SHOWING_SHELL;
        webkit_web_view_load_uri(s->view, s->shell_url);
    }
}

static void queue_pending_event(ArteryGtkShell *s, const char *line)
{
    if (s->pending_events == NULL) {
        return;
    }
    while ((guint)g_queue_get_length(s->pending_events) >= ARTERY_GTK_MAX_QUEUED_EVENTS) {
        char *old = (char *)g_queue_pop_head(s->pending_events);
        g_free(old);
    }
    g_queue_push_tail(s->pending_events, g_strdup(line));
}

static void clear_pending_events(ArteryGtkShell *s)
{
    if (s->pending_events == NULL) {
        return;
    }
    char *item = NULL;
    while ((item = (char *)g_queue_pop_head(s->pending_events)) != NULL) {
        g_free(item);
    }
}

static void deliver_or_queue_event(ArteryGtkShell *s, const char *line)
{
    uint64_t qlen = (s->pending_events != NULL) ? (uint64_t)g_queue_get_length(s->pending_events) : (uint64_t)0;
    if (artery_gtk_live_must_queue(s->loaded, &s->drain, qlen)) {
        queue_pending_event(s, line);
        return;
    }
    if (!s->origin_allowed) {
        return;
    }
    (void)artery_gtk_deliver_event(line);
}

static void drain_pending_events(ArteryGtkShell *s)
{
    if (!s->origin_allowed) {
        clear_pending_events(s);
        return;
    }
    if (s->pending_events == NULL || g_queue_is_empty(s->pending_events)) {
        return;
    }
    if (!artery_gtk_drain_claim(&s->drain)) {
        return;
    }
    do {
        while (s->loaded && !s->closing && !g_queue_is_empty(s->pending_events)) {
            char *item = (char *)g_queue_pop_head(s->pending_events);
            if (item == NULL) {
                break;
            }
            if (s->origin_allowed) {
                (void)artery_gtk_deliver_event(item);
            }
            g_free(item);
        }
    } while (artery_gtk_drain_finish(&s->drain) && s->loaded && !s->closing);
}

static void handle_ipc_line(ArteryGtkShell *s, const char *line)
{
    int kind = artery_gtk_ipc_line_kind(line);
    if (kind == -1) {
        return;
    }
    if (kind == -2) {
        stop_ipc_loop(s, 1);
        return;
    }
    if (kind == 2) {
        stop_ipc_loop(s, 0);
        return;
    }
    if (kind == 1) {
        apply_compositor_reload(s);
        return;
    }
    deliver_or_queue_event(s, line);
}

static gboolean append_inbound_and_extract(ArteryGtkShell *s, const char *data, size_t n)
{
    if (n > ARTERY_GTK_IPC_MAX_LINE || s->in_len > ARTERY_GTK_IPC_MAX_LINE - n) {
        stop_ipc_loop(s, 1);
        return FALSE;
    }
    size_t need = s->in_len + n;
    if (need > s->in_cap) {
        size_t cap = s->in_cap != 0 ? s->in_cap : 65536u;
        while (cap < need) {
            cap *= 2u;
        }
        char *nb = (char *)realloc(s->in_buf, cap);
        if (nb == NULL) {
            stop_ipc_loop(s, 1);
            return FALSE;
        }
        s->in_buf = nb;
        s->in_cap = cap;
    }
    memcpy(s->in_buf + s->in_len, data, n);
    s->in_len += n;

    size_t start = 0;
    while (start < s->in_len) {
        const char *nl = (const char *)memchr(s->in_buf + start, '\n', s->in_len - start);
        if (nl == NULL) {
            break;
        }
        size_t pos = (size_t)(nl - s->in_buf);
        size_t len = pos - start;
        if (len > 0 && s->in_buf[start + len - 1u] == '\r') {
            len--;
        }
        if (memchr(s->in_buf + start, '\0', len) != NULL) {
            stop_ipc_loop(s, 1);
            return FALSE;
        }
        char *line = (char *)malloc(len + 1u);
        if (line == NULL) {
            stop_ipc_loop(s, 1);
            return FALSE;
        }
        memcpy(line, s->in_buf + start, len);
        line[len] = '\0';
        start = pos + 1u;
        handle_ipc_line(s, line);
        free(line);
        if (s->closing) {
            return FALSE;
        }
    }

    if (start > 0) {
        size_t rem = s->in_len - start;
        if (rem > 0) {
            memmove(s->in_buf, s->in_buf + start, rem);
        }
        s->in_len = rem;
    }
    return !s->closing;
}

static void read_ipc_available(ArteryGtkShell *s)
{
    char chunk[65536];
    while (!s->closing) {
        ssize_t n = recv(s->ipc_fd, chunk, sizeof(chunk), 0);
        if (n > 0) {
            if (!append_inbound_and_extract(s, chunk, (size_t)n)) {
                return;
            }
            continue;
        }
        if (n == 0) {
            stop_ipc_loop(s, 1);
            return;
        }
        if (errno == EINTR) {
            continue;
        }
        if (errno == EAGAIN || errno == EWOULDBLOCK) {
            return;
        }
        stop_ipc_loop(s, 1);
        return;
    }
}

static gboolean on_ipc_fd_cb(gint fd, GIOCondition condition, gpointer user_data)
{
    (void)fd;
    (void)condition;
    ArteryGtkShell *s = (ArteryGtkShell *)user_data;
    if (s->closing) {
        return G_SOURCE_REMOVE;
    }
    read_ipc_available(s);
    if (!s->closing && !flush_outbound_c(s)) {
        stop_ipc_loop(s, 1);
    }
    if (s->closing) {
        return G_SOURCE_REMOVE;
    }
    ensure_out_source(s);
    return G_SOURCE_CONTINUE;
}

static gboolean on_pending_reload_timer(gpointer data)
{
    ArteryGtkShell *s = (ArteryGtkShell *)data;
    s->pending_reload_id = 0;
    apply_shell_reload(s, 0);
    return G_SOURCE_REMOVE;
}

static void on_uri_notify(GObject *obj, GParamSpec *pspec, gpointer user_data)
{
    (void)pspec;
    ArteryGtkShell *s = (ArteryGtkShell *)user_data;
    const char *uri = webkit_web_view_get_uri(WEBKIT_WEB_VIEW(obj));
    if (uri == NULL) {
        s->has_uri = 0;
        s->origin_allowed = 0;
        return;
    }
    s->has_uri = 1;
    if (s->check_origin != NULL) {
        s->origin_allowed = s->check_origin(s->user, uri) ? 1 : 0;
    } else {
        s->origin_allowed = artery_gtk_fallback_origin_allowed(uri);
    }
}

static void on_script_message(WebKitUserContentManager *mgr, JSCValue *val, gpointer user_data)
{
    (void)mgr;
    ArteryGtkShell *s = (ArteryGtkShell *)user_data;
    if (!s->origin_allowed || s->on_message == NULL || val == NULL) {
        return;
    }
    char *json = jsc_value_is_string(val)
        ? jsc_value_to_string(val)
        : jsc_value_to_json(val, 0);
    if (json != NULL) {
        s->on_message(s->user, json);
        g_free(json);
        if (!s->closing && !flush_outbound_c(s)) {
            stop_ipc_loop(s, 1);
        }
        if (!s->closing) {
            ensure_out_source(s);
        }
    }
}

static void on_load_changed(WebKitWebView *view, WebKitLoadEvent evt, gpointer user_data)
{
    (void)view;
    ArteryGtkShell *s = (ArteryGtkShell *)user_data;
    if (evt == WEBKIT_LOAD_FINISHED) {
        s->loaded = 1;
        drain_pending_events(s);
    } else {
        s->loaded = 0;
    }
}

static gboolean on_load_failed(WebKitWebView *view, WebKitLoadEvent evt,
    const char *failing_uri, GError *error, gpointer user_data)
{
    (void)evt;
    ArteryGtkShell *s = (ArteryGtkShell *)user_data;
    if (error != NULL && g_error_matches(error, WEBKIT_NETWORK_ERROR, WEBKIT_NETWORK_ERROR_CANCELLED)) {
        return TRUE;
    }
    s->loaded = 0;
    if (s->showing == ARTERY_SHOWING_FALLBACK ||
        (failing_uri != NULL && strcmp(failing_uri, ARTERY_GTK_FALLBACK_URI) == 0)) {
        s->showing = ARTERY_SHOWING_ERROR_PAGE;
        return FALSE;
    }
    s->showing = ARTERY_SHOWING_FALLBACK;
    s->origin_allowed = 0;
    webkit_web_view_load_html(view,
        s->fallback_html != NULL ? s->fallback_html : "",
        ARTERY_GTK_FALLBACK_URI);
    return TRUE;
}

static void on_web_process_terminated(WebKitWebView *view,
    WebKitWebProcessTerminationReason reason, gpointer user_data)
{
    (void)view;
    ArteryGtkShell *s = (ArteryGtkShell *)user_data;
    if (reason == WEBKIT_WEB_PROCESS_TERMINATED_BY_API) {
        return;
    }
    s->loaded = 0;
    gint64 now = g_get_monotonic_time();
    if (s->last_death_us > 0 && (now - s->last_death_us) >= 60 * G_USEC_PER_SEC) {
        s->crashes = 0;
        s->died = 0;
        s->slow_reloads = 0;
        cancel_pending_reload(s);
    }
    s->last_death_us = now;
    s->died++;

    if (reason == WEBKIT_WEB_PROCESS_EXCEEDED_MEMORY_LIMIT) {
        s->slow_reloads++;
        if (s->slow_reloads > ARTERY_GTK_DEGRADED_RELOAD_LIMIT) {
            s->exit_code = ARTERY_GTK_EXIT_DEGRADED_EXHAUSTED;
            s->has_exit_code = 1;
            if (s->app != NULL) {
                g_application_quit(G_APPLICATION(s->app));
            }
            return;
        }
        guint delay = 1u << (s->slow_reloads - 1u);
        if (delay > 30u) {
            delay = 30u;
        }
        cancel_pending_reload(s);
        s->pending_reload_id = g_timeout_add_seconds(delay, on_pending_reload_timer, s);
        return;
    }

    s->crashes++;
    if (s->crashes < ARTERY_GTK_CRASH_LIMIT) {
        cancel_pending_reload(s);
        s->pending_reload_id = g_idle_add(on_pending_reload_timer, s);
        return;
    }
    if (!s->degraded) {
        s->exit_code = ARTERY_GTK_EXIT_RETRY_WITHOUT_DMABUF;
        s->has_exit_code = 1;
        if (s->app != NULL) {
            g_application_quit(G_APPLICATION(s->app));
        }
        return;
    }
    s->slow_reloads++;
    if (s->slow_reloads > ARTERY_GTK_DEGRADED_RELOAD_LIMIT) {
        s->exit_code = ARTERY_GTK_EXIT_DEGRADED_EXHAUSTED;
        s->has_exit_code = 1;
        if (s->app != NULL) {
            g_application_quit(G_APPLICATION(s->app));
        }
        return;
    }
    guint delay = 1u << (s->slow_reloads - 1u);
    if (delay > 30u) {
        delay = 30u;
    }
    cancel_pending_reload(s);
    s->pending_reload_id = g_timeout_add_seconds(delay, on_pending_reload_timer, s);
}

static void on_window_destroy(GtkWidget *widget, gpointer user_data)
{
    (void)widget;
    ArteryGtkShell *s = (ArteryGtkShell *)user_data;
    cancel_pending_reload(s);
    s->view = NULL;
    remove_css_provider(s);
}

static void on_activate(GtkApplication *app, gpointer user_data)
{
    ArteryGtkShell *s = (ArteryGtkShell *)user_data;
    if (s->view != NULL) {
        return;
    }
    s->app = app;

    WebKitUserContentManager *mgr = webkit_user_content_manager_new();
    if (!webkit_user_content_manager_register_script_message_handler(mgr, "viewport", NULL)) {
        g_object_unref(mgr);
        return;
    }
    if (s->subframe_guard_js != NULL && s->subframe_guard_js[0] != '\0') {
        WebKitUserScript *guard = webkit_user_script_new(
            s->subframe_guard_js,
            WEBKIT_USER_CONTENT_INJECT_ALL_FRAMES,
            WEBKIT_USER_SCRIPT_INJECT_AT_DOCUMENT_START,
            NULL,
            NULL);
        if (guard != NULL) {
            webkit_user_content_manager_add_script(mgr, guard);
            webkit_user_script_unref(guard);
        }
    }

    WebKitWebView *view = WEBKIT_WEB_VIEW(g_object_new(
        WEBKIT_TYPE_WEB_VIEW,
        "user-content-manager", mgr,
        NULL));
    s->view = view;

    GdkRGBA bg = s->transparent
        ? (GdkRGBA){0.0, 0.0, 0.0, 0.0}
        : (GdkRGBA){0.0, 0.0, 0.0, 1.0};
    webkit_web_view_set_background_color(view, &bg);

    if (s->inspector) {
        WebKitSettings *settings = webkit_web_view_get_settings(view);
        if (settings != NULL) {
            webkit_settings_set_enable_developer_extras(settings, TRUE);
        }
    }

    g_signal_connect(mgr, "script-message-received::viewport", G_CALLBACK(on_script_message), s);
    g_signal_connect(view, "notify::uri", G_CALLBACK(on_uri_notify), s);
    g_signal_connect(view, "load-changed", G_CALLBACK(on_load_changed), s);
    g_signal_connect(view, "load-failed", G_CALLBACK(on_load_failed), s);
    g_signal_connect(view, "web-process-terminated", G_CALLBACK(on_web_process_terminated), s);

    GtkWidget *window = gtk_application_window_new(app);
    gtk_window_set_title(GTK_WINDOW(window), "viewport shell");
    gtk_window_set_decorated(GTK_WINDOW(window), FALSE);
    gtk_window_set_default_size(GTK_WINDOW(window), s->width, s->height);
    gtk_window_set_child(GTK_WINDOW(window), GTK_WIDGET(view));
    g_signal_connect(window, "destroy", G_CALLBACK(on_window_destroy), s);

    if (s->transparent) {
        GtkCssProvider *css = gtk_css_provider_new();
#if GTK_CHECK_VERSION(4, 12, 0)
        gtk_css_provider_load_from_string(css,
            "window, window > * { background: transparent; }");
#else
        gtk_css_provider_load_from_data(css,
            "window, window > * { background: transparent; }", -1);
#endif
        GdkDisplay *display = gtk_widget_get_display(window);
        gtk_style_context_add_provider_for_display(
            display,
            GTK_STYLE_PROVIDER(css),
            GTK_STYLE_PROVIDER_PRIORITY_APPLICATION);
        s->css = css;
        s->css_display = display;
    }

    webkit_web_view_load_uri(view, s->shell_url);
    gtk_window_present(GTK_WINDOW(window));
    g_object_unref(mgr);
}

int artery_gtk_run(
    const char *shell_url,
    const char *subframe_guard_js,
    const char *fallback_html,
    int transparent,
    int inspector,
    int degraded,
    int ipc_fd,
    int width,
    int height,
    uint64_t user,
    ArteryGtkMessageCb on_message,
    ArteryGtkOriginAllowedCb check_origin)
{
    if (shell_url == NULL || shell_url[0] == '\0' || ipc_fd < 0) {
        return 1;
    }
    ArteryGtkShell shell;
    memset(&shell, 0, sizeof(shell));
    shell.shell_url = shell_url;
    shell.subframe_guard_js = subframe_guard_js;
    shell.fallback_html = fallback_html;
    shell.transparent = transparent;
    shell.inspector = inspector;
    shell.degraded = degraded;
    shell.showing = ARTERY_SHOWING_SHELL;
    shell.user = user;
    shell.on_message = on_message;
    shell.check_origin = check_origin;
    shell.ipc_fd = ipc_fd;
    shell.width = width > 0 ? width : 1920;
    shell.height = height > 0 ? height : 1080;
    shell.loaded = 0;
    shell.pending_events = g_queue_new();
    artery_gtk_drain_init(&shell.drain);

    GtkApplication *app = gtk_application_new(ARTERY_GTK_APP_ID, G_APPLICATION_NON_UNIQUE);
    shell.app = app;
    g_signal_connect(app, "activate", G_CALLBACK(on_activate), &shell);

    shell.ipc_source = g_unix_fd_source_new(ipc_fd, G_IO_IN | G_IO_HUP | G_IO_ERR);
    g_source_set_callback(shell.ipc_source, G_SOURCE_FUNC(on_ipc_fd_cb), &shell, NULL);
    g_source_attach(shell.ipc_source, NULL);
    g_active_shell = &shell;

    if (check_origin != NULL) {
        shell.origin_allowed = check_origin(user, shell_url) ? 1 : 0;
        shell.has_uri = 1;
    }

    read_ipc_available(&shell);
    int status = 1;
    if (!shell.closing) {
        status = g_application_run(G_APPLICATION(app), 0, NULL);
    }
    shell.app = NULL;
    shell.view = NULL;

    cancel_pending_reload(&shell);
    if (shell.ipc_source != NULL) {
        g_source_destroy(shell.ipc_source);
        g_source_unref(shell.ipc_source);
        shell.ipc_source = NULL;
    }
    if (shell.out_source != NULL) {
        g_source_destroy(shell.out_source);
        g_source_unref(shell.out_source);
        shell.out_source = NULL;
    }
    if (shell.pending_events != NULL) {
        clear_pending_events(&shell);
        g_queue_free(shell.pending_events);
        shell.pending_events = NULL;
    }
    free(shell.in_buf);
    shell.in_buf = NULL;
    free(shell.out_buf);
    shell.out_buf = NULL;
    remove_css_provider(&shell);
    g_object_unref(app);
    g_active_shell = NULL;

    if (shell.has_exit_code) {
        return shell.exit_code;
    }
    return status;
}

#else /* !ARTERY_HAS_WEBKITGTK */

int artery_gtk_queue_outbound(int fd, const char *json)
{
    (void)fd;
    (void)json;
    return -ENOSYS;
}

int artery_gtk_eval_script(const char *script)
{
    (void)script;
    return -ENOSYS;
}

int artery_gtk_run(
    const char *shell_url,
    const char *subframe_guard_js,
    const char *fallback_html,
    int transparent,
    int inspector,
    int degraded,
    int ipc_fd,
    int width,
    int height,
    uint64_t user,
    ArteryGtkMessageCb on_message,
    ArteryGtkOriginAllowedCb check_origin)
{
    (void)shell_url;
    (void)subframe_guard_js;
    (void)fallback_html;
    (void)transparent;
    (void)inspector;
    (void)degraded;
    (void)ipc_fd;
    (void)width;
    (void)height;
    (void)user;
    (void)on_message;
    (void)check_origin;
    return -ENOSYS;
}

#endif /* ARTERY_HAS_WEBKITGTK */
