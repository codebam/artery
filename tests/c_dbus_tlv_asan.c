/* SPDX-License-Identifier: MIT
 *
 * Standalone ASan/UBSan test harness for pkg/artery_dbus/c/artery_dbus.c
 * with an in-process mock libdbus interposer (overrides dlopen/dlsym).
 */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include "artery_dbus.h"

#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#if defined(__has_include) && __has_include(<dbus/dbus.h>)
#include <dbus/dbus.h>
#else
typedef uint32_t dbus_bool_t;
typedef struct DBusConnection DBusConnection;
typedef struct DBusMessage DBusMessage;
typedef struct DBusPendingCall DBusPendingCall;

typedef struct DBusError {
    const char *name;
    const char *message;
    unsigned int dummy1 : 1;
    unsigned int dummy2 : 1;
    unsigned int dummy3 : 1;
    unsigned int dummy4 : 1;
    unsigned int dummy5 : 1;
    void *padding1;
} DBusError;

typedef struct DBusMessageIter {
    void *dummy1;
    void *dummy2;
    uint32_t dummy3;
    int dummy4;
    int dummy5;
    int dummy6;
    int dummy7;
    int dummy8;
    int dummy9;
    int dummy10;
    int dummy11;
    int pad1;
    void *pad2;
    void *pad3;
} DBusMessageIter;

typedef enum {
    DBUS_BUS_SESSION = 0,
    DBUS_BUS_SYSTEM = 1,
    DBUS_BUS_STARTER = 2
} DBusBusType;

typedef enum {
    DBUS_HANDLER_RESULT_HANDLED = 0,
    DBUS_HANDLER_RESULT_NOT_YET_HANDLED = 1,
    DBUS_HANDLER_RESULT_NEED_MEMORY = 2
} DBusHandlerResult;

#define DBUS_MESSAGE_TYPE_INVALID       0
#define DBUS_MESSAGE_TYPE_METHOD_CALL   1
#define DBUS_MESSAGE_TYPE_METHOD_RETURN 2
#define DBUS_MESSAGE_TYPE_ERROR         3
#define DBUS_MESSAGE_TYPE_SIGNAL        4

#define DBUS_TYPE_INVALID     ((int)'\0')
#define DBUS_TYPE_BYTE        ((int)'y')
#define DBUS_TYPE_BOOLEAN     ((int)'b')
#define DBUS_TYPE_INT16       ((int)'n')
#define DBUS_TYPE_UINT16      ((int)'q')
#define DBUS_TYPE_INT32       ((int)'i')
#define DBUS_TYPE_UINT32      ((int)'u')
#define DBUS_TYPE_INT64       ((int)'x')
#define DBUS_TYPE_UINT64      ((int)'t')
#define DBUS_TYPE_DOUBLE      ((int)'d')
#define DBUS_TYPE_STRING      ((int)'s')
#define DBUS_TYPE_OBJECT_PATH ((int)'o')
#define DBUS_TYPE_SIGNATURE   ((int)'g')
#define DBUS_TYPE_UNIX_FD     ((int)'h')
#define DBUS_TYPE_ARRAY       ((int)'a')
#define DBUS_TYPE_VARIANT     ((int)'v')
#define DBUS_TYPE_STRUCT      ((int)'r')
#define DBUS_TYPE_DICT_ENTRY  ((int)'e')

#define DBUS_DISPATCH_DATA_REMAINS 0
#define DBUS_DISPATCH_COMPLETE     1
#define DBUS_DISPATCH_NEED_MEMORY  2
#endif

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

static void *xmalloc(size_t n)
{
    void *p = malloc(n ? n : 1);
    if (!p) {
        fprintf(stderr, "out of memory\n");
        exit(1);
    }
    return p;
}

static void *xcalloc(size_t n, size_t sz)
{
    void *p = calloc(n ? n : 1, sz ? sz : 1);
    if (!p) {
        fprintf(stderr, "out of memory\n");
        exit(1);
    }
    return p;
}

static char *xstrdup(const char *s)
{
    if (!s) {
        return NULL;
    }
    size_t n = strlen(s);
    char *d = (char *)xmalloc(n + 1);
    memcpy(d, s, n + 1);
    return d;
}

/* ------------------------------------------------------------------ */
/* Minimal mock DBusMessage / iterator model                           */
/* ------------------------------------------------------------------ */

typedef struct MockVal MockVal;
typedef struct MockMsg MockMsg;
typedef struct MockConn MockConn;

struct MockVal {
    int type;
    char *declared_sig;
    union {
        uint8_t u8;
        dbus_bool_t b;
        int16_t i16;
        uint16_t u16;
        int32_t i32;
        uint32_t u32;
        int64_t i64;
        uint64_t u64;
        double f64;
        char *str;
        int fd;
    } v;
    MockVal **kids;
    size_t nkids;
    size_t capkids;
};

struct MockMsg {
    int type;
    uint32_t serial;
    uint32_t reply_serial;
    char *dest;
    char *sender;
    char *path;
    char *iface;
    char *member;
    char *error_name;
    char *error_message;
    dbus_bool_t no_reply;
    MockVal **args;
    size_t nargs;
    size_t capargs;
};

struct MockConn {
    int refs;
    int closed;
    int connected;
    int unix_fd;
    int bus_type;
    MockMsg **pending;
    size_t npending;
    size_t cappending;
};

/* Iterator state is stored in the first 24 bytes of the caller's
 * DBusMessageIter (both the real libdbus struct and our fallback are larger
 * than this and begin with two pointer-sized fields). */
typedef struct MockIterState {
    void *owner;       /* MockMsg* for root, MockVal* for container */
    size_t index;
    int is_container;
    int pad;
} MockIterState;

static void iter_store(DBusMessageIter *it, const MockIterState *st)
{
    memcpy(it, st, sizeof(*st));
}

static void iter_load(const DBusMessageIter *it, MockIterState *st)
{
    memcpy(st, it, sizeof(*st));
}

static void mock_val_push(MockVal ***arr, size_t *n, size_t *cap, MockVal *v)
{
    if (*n == *cap) {
        size_t nc = *cap ? *cap * 2 : 4;
        MockVal **na = (MockVal **)xmalloc(nc * sizeof(MockVal *));
        if (*arr) {
            memcpy(na, *arr, *n * sizeof(MockVal *));
            free(*arr);
        }
        *arr = na;
        *cap = nc;
    }
    (*arr)[(*n)++] = v;
}

static void mock_msg_push(MockMsg *m, MockVal *v)
{
    if (m->nargs == m->capargs) {
        size_t nc = m->capargs ? m->capargs * 2 : 4;
        MockVal **na = (MockVal **)xmalloc(nc * sizeof(MockVal *));
        if (m->args) {
            memcpy(na, m->args, m->nargs * sizeof(MockVal *));
            free(m->args);
        }
        m->args = na;
        m->capargs = nc;
    }
    m->args[m->nargs++] = v;
}

static void mock_val_free(MockVal *v)
{
    if (!v) {
        return;
    }
    free(v->declared_sig);
    if (v->type == DBUS_TYPE_STRING || v->type == DBUS_TYPE_OBJECT_PATH ||
        v->type == DBUS_TYPE_SIGNATURE) {
        free(v->v.str);
    }
    for (size_t i = 0; i < v->nkids; i++) {
        mock_val_free(v->kids[i]);
    }
    free(v->kids);
    free(v);
}

static MockVal *mock_val_clone(const MockVal *v)
{
    if (!v) {
        return NULL;
    }
    MockVal *c = (MockVal *)xcalloc(1, sizeof(*c));
    c->type = v->type;
    c->declared_sig = xstrdup(v->declared_sig);
    if (v->type == DBUS_TYPE_STRING || v->type == DBUS_TYPE_OBJECT_PATH ||
        v->type == DBUS_TYPE_SIGNATURE) {
        c->v.str = xstrdup(v->v.str);
    } else {
        c->v = v->v;
    }
    if (v->nkids > 0) {
        c->kids = (MockVal **)xmalloc(v->nkids * sizeof(MockVal *));
        for (size_t i = 0; i < v->nkids; i++) {
            c->kids[i] = mock_val_clone(v->kids[i]);
        }
        c->nkids = v->nkids;
        c->capkids = v->nkids;
    }
    return c;
}

static void mock_msg_free(MockMsg *m)
{
    if (!m) {
        return;
    }
    free(m->dest);
    free(m->sender);
    free(m->path);
    free(m->iface);
    free(m->member);
    free(m->error_name);
    free(m->error_message);
    for (size_t i = 0; i < m->nargs; i++) {
        mock_val_free(m->args[i]);
    }
    free(m->args);
    free(m);
}

static MockMsg *mock_msg_clone(const MockMsg *m)
{
    if (!m) {
        return NULL;
    }
    MockMsg *c = (MockMsg *)xcalloc(1, sizeof(*c));
    c->type = m->type;
    c->serial = m->serial;
    c->reply_serial = m->reply_serial;
    c->dest = xstrdup(m->dest);
    c->sender = xstrdup(m->sender);
    c->path = xstrdup(m->path);
    c->iface = xstrdup(m->iface);
    c->member = xstrdup(m->member);
    c->error_name = xstrdup(m->error_name);
    c->error_message = xstrdup(m->error_message);
    c->no_reply = m->no_reply;
    if (m->nargs > 0) {
        c->args = (MockVal **)xmalloc(m->nargs * sizeof(MockVal *));
        for (size_t i = 0; i < m->nargs; i++) {
            c->args[i] = mock_val_clone(m->args[i]);
        }
        c->nargs = m->nargs;
        c->capargs = m->nargs;
    }
    return c;
}

static size_t iter_list_count(const MockIterState *st)
{
    if (!st->owner) {
        return 0;
    }
    if (st->is_container) {
        MockVal *c = (MockVal *)st->owner;
        return c->nkids;
    }
    MockMsg *m = (MockMsg *)st->owner;
    return m->nargs;
}

static MockVal **iter_list_items(const MockIterState *st)
{
    if (!st->owner) {
        return NULL;
    }
    if (st->is_container) {
        MockVal *c = (MockVal *)st->owner;
        return c->kids;
    }
    MockMsg *m = (MockMsg *)st->owner;
    return m->args;
}

static MockVal *iter_current(const MockIterState *st)
{
    size_t n = iter_list_count(st);
    if (st->index >= n) {
        return NULL;
    }
    MockVal **items = iter_list_items(st);
    return items ? items[st->index] : NULL;
}

static void iter_append(const MockIterState *st, MockVal *v)
{
    if (!st->owner) {
        mock_val_free(v);
        return;
    }
    if (st->is_container) {
        MockVal *c = (MockVal *)st->owner;
        mock_val_push(&c->kids, &c->nkids, &c->capkids, v);
    } else {
        mock_msg_push((MockMsg *)st->owner, v);
    }
}

typedef struct SigBuf {
    char *s;
    size_t len;
    size_t cap;
} SigBuf;

static void sb_add(SigBuf *b, const char *s, size_t n)
{
    if (b->len + n + 1 > b->cap) {
        size_t nc = b->cap ? b->cap * 2 : 32;
        while (nc < b->len + n + 1) {
            nc *= 2;
        }
        char *ns = (char *)xmalloc(nc);
        if (b->s) {
            memcpy(ns, b->s, b->len);
            free(b->s);
        }
        b->s = ns;
        b->cap = nc;
    }
    memcpy(b->s + b->len, s, n);
    b->len += n;
    b->s[b->len] = '\0';
}

static void sb_char(SigBuf *b, char c)
{
    sb_add(b, &c, 1);
}

static void sig_add_value(const MockVal *v, SigBuf *b);

static void sig_add_basic(int type, SigBuf *b)
{
    char c = '?';
    switch (type) {
    case DBUS_TYPE_BYTE: c = 'y'; break;
    case DBUS_TYPE_BOOLEAN: c = 'b'; break;
    case DBUS_TYPE_INT16: c = 'n'; break;
    case DBUS_TYPE_UINT16: c = 'q'; break;
    case DBUS_TYPE_INT32: c = 'i'; break;
    case DBUS_TYPE_UINT32: c = 'u'; break;
    case DBUS_TYPE_INT64: c = 'x'; break;
    case DBUS_TYPE_UINT64: c = 't'; break;
    case DBUS_TYPE_DOUBLE: c = 'd'; break;
    case DBUS_TYPE_STRING: c = 's'; break;
    case DBUS_TYPE_OBJECT_PATH: c = 'o'; break;
    case DBUS_TYPE_SIGNATURE: c = 'g'; break;
    case DBUS_TYPE_UNIX_FD: c = 'h'; break;
    case DBUS_TYPE_VARIANT: c = 'v'; break;
    default: break;
    }
    sb_char(b, c);
}

static void sig_add_value(const MockVal *v, SigBuf *b)
{
    if (!v) {
        return;
    }
    switch (v->type) {
    case DBUS_TYPE_ARRAY:
        sb_char(b, 'a');
        if (v->declared_sig && v->declared_sig[0] != '\0') {
            sb_add(b, v->declared_sig, strlen(v->declared_sig));
        } else if (v->nkids > 0) {
            sig_add_value(v->kids[0], b);
        }
        break;
    case DBUS_TYPE_STRUCT:
        sb_char(b, '(');
        for (size_t i = 0; i < v->nkids; i++) {
            sig_add_value(v->kids[i], b);
        }
        sb_char(b, ')');
        break;
    case DBUS_TYPE_DICT_ENTRY:
        sb_char(b, '{');
        for (size_t i = 0; i < v->nkids; i++) {
            sig_add_value(v->kids[i], b);
        }
        sb_char(b, '}');
        break;
    case DBUS_TYPE_VARIANT:
        sb_char(b, 'v');
        break;
    default:
        sig_add_basic(v->type, b);
        break;
    }
}

/* ------------------------------------------------------------------ */
/* Mock global configuration                                           */
/* ------------------------------------------------------------------ */

static MockConn *g_last_conn = NULL;
static int g_last_bus_type = -1;
static int g_fail_bus_get = 0;
static int g_fail_open_private = 0;
static int g_bus_register_fail = 0;
static int g_name_error = 0;
static int g_match_error = 0;
static int g_request_name_rc = 1;
static int g_release_name_rc = 1;
static int g_release_calls = 0;
static char g_last_release_name[128];
static int g_open_private_calls = 0;

static void reset_mock(void)
{
    g_last_conn = NULL;
    g_last_bus_type = -1;
    g_fail_bus_get = 0;
    g_fail_open_private = 0;
    g_bus_register_fail = 0;
    g_name_error = 0;
    g_match_error = 0;
    g_request_name_rc = 1;
    g_release_name_rc = 1;
    g_release_calls = 0;
    memset(g_last_release_name, 0, sizeof(g_last_release_name));
    g_open_private_calls = 0;
}

static void mock_set_error(DBusError *e, const char *name, const char *msg)
{
    if (!e) {
        return;
    }
    memset(e, 0, sizeof(*e));
    e->name = name;
    e->message = msg;
}

static void mock_clear_error(DBusError *e)
{
    if (e) {
        memset(e, 0, sizeof(*e));
    }
}

static void mock_conn_free(MockConn *c)
{
    if (!c) {
        return;
    }
    if (g_last_conn == c) {
        g_last_conn = NULL;
    }
    for (size_t i = 0; i < c->npending; i++) {
        mock_msg_free(c->pending[i]);
    }
    free(c->pending);
    free(c);
}

static size_t pending_count(void)
{
    return g_last_conn ? g_last_conn->npending : 0;
}

static MockMsg *pending_at(size_t i)
{
    if (!g_last_conn || i >= g_last_conn->npending) {
        return NULL;
    }
    return g_last_conn->pending[i];
}

/* ------------------------------------------------------------------ */
/* libdbus symbol stubs                                                */
/* ------------------------------------------------------------------ */

static void mock_error_init(DBusError *error)
{
    mock_clear_error(error);
}

static void mock_error_free(DBusError *error)
{
    mock_clear_error(error);
}

static dbus_bool_t mock_error_is_set(const DBusError *error)
{
    return (error && (error->name != NULL || error->message != NULL)) ? 1u : 0u;
}

static dbus_bool_t mock_threads_init_default(void)
{
    return 1;
}

static MockConn *mock_conn_new(int bus_type)
{
    MockConn *c = (MockConn *)xcalloc(1, sizeof(*c));
    c->refs = 1;
    c->connected = 1;
    c->unix_fd = -1;
    c->bus_type = bus_type;
    return c;
}

static DBusConnection *mock_bus_get_private(DBusBusType type, DBusError *error)
{
    g_last_bus_type = (int)type;
    if (g_fail_bus_get) {
        mock_set_error(error, "mock.bus.Error", "mock bus unavailable");
        return NULL;
    }
    MockConn *c = mock_conn_new((int)type);
    g_last_conn = c;
    return (DBusConnection *)c;
}

static dbus_bool_t mock_bus_register(DBusConnection *conn, DBusError *error)
{
    (void)conn;
    if (g_bus_register_fail) {
        mock_set_error(error, "mock.bus.RegisterError", "mock register failed");
        return 0;
    }
    return 1;
}

static const char *mock_bus_get_unique_name(DBusConnection *conn)
{
    (void)conn;
    return ":1.42";
}

static int mock_bus_request_name(DBusConnection *conn, const char *name,
    unsigned int flags, DBusError *error)
{
    (void)conn;
    (void)name;
    (void)flags;
    if (g_name_error) {
        mock_set_error(error, "mock.bus.NameError", "mock request failed");
        return -1;
    }
    return g_request_name_rc;
}

static int mock_bus_release_name(DBusConnection *conn, const char *name, DBusError *error)
{
    (void)conn;
    g_release_calls++;
    if (name) {
        snprintf(g_last_release_name, sizeof(g_last_release_name), "%s", name);
    }
    if (g_name_error) {
        mock_set_error(error, "mock.bus.NameError", "mock release failed");
        return -1;
    }
    return g_release_name_rc;
}

static void mock_bus_add_match(DBusConnection *conn, const char *rule, DBusError *error)
{
    (void)conn;
    (void)rule;
    if (g_match_error) {
        mock_set_error(error, "mock.bus.MatchError", "mock add match failed");
    }
}

static void mock_bus_remove_match(DBusConnection *conn, const char *rule, DBusError *error)
{
    (void)conn;
    (void)rule;
    if (g_match_error) {
        mock_set_error(error, "mock.bus.MatchError", "mock remove match failed");
    }
}

static DBusConnection *mock_connection_open_private(const char *address, DBusError *error)
{
    g_open_private_calls++;
    if (g_fail_open_private) {
        mock_set_error(error, "mock.conn.Error", "mock private open failed");
        return NULL;
    }
    if (!address || !address[0]) {
        mock_set_error(error, "mock.conn.Error", "empty address");
        return NULL;
    }
    MockConn *c = mock_conn_new(-1);
    g_last_conn = c;
    return (DBusConnection *)c;
}

static void mock_connection_set_exit_on_disconnect(DBusConnection *conn, dbus_bool_t exit_on)
{
    (void)conn;
    (void)exit_on;
}

static void mock_connection_close(DBusConnection *conn)
{
    if (conn) {
        ((MockConn *)conn)->closed = 1;
    }
}

static void mock_connection_unref(DBusConnection *conn)
{
    if (!conn) {
        return;
    }
    MockConn *c = (MockConn *)conn;
    c->refs--;
    if (c->refs <= 0) {
        mock_conn_free(c);
    }
}

static dbus_bool_t mock_connection_get_unix_fd(DBusConnection *conn, int *fd)
{
    MockConn *c = (MockConn *)conn;
    if (!c || c->unix_fd < 0 || !fd) {
        return 0;
    }
    *fd = c->unix_fd;
    return 1;
}

static dbus_bool_t mock_connection_read_write(DBusConnection *conn, int timeout_ms)
{
    (void)timeout_ms;
    MockConn *c = (MockConn *)conn;
    return (c && c->connected) ? 1u : 0u;
}

static dbus_bool_t mock_connection_read_write_dispatch(DBusConnection *conn, int timeout_ms)
{
    (void)timeout_ms;
    MockConn *c = (MockConn *)conn;
    return (c && c->connected) ? 1u : 0u;
}

static DBusMessage *mock_connection_pop_message(DBusConnection *conn)
{
    MockConn *c = (MockConn *)conn;
    if (!c || c->npending == 0) {
        return NULL;
    }
    MockMsg *m = c->pending[0];
    if (c->npending > 1) {
        memmove(&c->pending[0], &c->pending[1], (c->npending - 1) * sizeof(MockMsg *));
    }
    c->npending--;
    return (DBusMessage *)m;
}

static int mock_connection_get_dispatch_status(DBusConnection *conn)
{
    MockConn *c = (MockConn *)conn;
    return (c && c->npending > 0) ? DBUS_DISPATCH_DATA_REMAINS : DBUS_DISPATCH_COMPLETE;
}

static void mock_conn_push(MockConn *c, MockMsg *m)
{
    if (c->npending == c->cappending) {
        size_t nc = c->cappending ? c->cappending * 2 : 4;
        MockMsg **na = (MockMsg **)xmalloc(nc * sizeof(MockMsg *));
        if (c->pending) {
            memcpy(na, c->pending, c->npending * sizeof(MockMsg *));
            free(c->pending);
        }
        c->pending = na;
        c->cappending = nc;
    }
    c->pending[c->npending++] = m;
}

static dbus_bool_t mock_connection_send(DBusConnection *conn, DBusMessage *msg, uint32_t *serial)
{
    MockConn *c = (MockConn *)conn;
    MockMsg *m = (MockMsg *)msg;
    if (!c || !m) {
        return 0;
    }
    MockMsg *copy = mock_msg_clone(m);
    mock_conn_push(c, copy);
    if (serial) {
        *serial = ++m->serial;
    }
    return 1;
}

static void mock_connection_flush(DBusConnection *conn)
{
    (void)conn;
}

static DBusMessage *mock_connection_send_with_reply_and_block(
    DBusConnection *conn, DBusMessage *msg, int timeout_ms, DBusError *error)
{
    (void)conn;
    (void)msg;
    (void)timeout_ms;
    mock_set_error(error, "mock.call.Error", "mock call has no reply");
    return NULL;
}

static dbus_bool_t mock_connection_get_is_connected(DBusConnection *conn)
{
    MockConn *c = (MockConn *)conn;
    return (c && c->connected) ? 1u : 0u;
}

static DBusMessage *mock_message_new(int msg_type)
{
    MockMsg *m = (MockMsg *)xcalloc(1, sizeof(*m));
    m->type = msg_type;
    return (DBusMessage *)m;
}

static DBusMessage *mock_message_new_method_call(
    const char *dest, const char *path, const char *iface, const char *method)
{
    MockMsg *m = (MockMsg *)mock_message_new(DBUS_MESSAGE_TYPE_METHOD_CALL);
    m->dest = xstrdup(dest);
    m->path = xstrdup(path);
    m->iface = xstrdup(iface);
    m->member = xstrdup(method);
    return (DBusMessage *)m;
}

static DBusMessage *mock_message_new_method_return(DBusMessage *call)
{
    MockMsg *m = (MockMsg *)mock_message_new(DBUS_MESSAGE_TYPE_METHOD_RETURN);
    if (call) {
        m->reply_serial = ((MockMsg *)call)->serial;
    }
    return (DBusMessage *)m;
}

static DBusMessage *mock_message_new_error(
    DBusMessage *reply_to, const char *name, const char *msg)
{
    MockMsg *m = (MockMsg *)mock_message_new(DBUS_MESSAGE_TYPE_ERROR);
    if (reply_to) {
        m->reply_serial = ((MockMsg *)reply_to)->serial;
    }
    m->error_name = xstrdup(name);
    m->error_message = xstrdup(msg);
    return (DBusMessage *)m;
}

static DBusMessage *mock_message_new_signal(const char *path, const char *iface, const char *name)
{
    MockMsg *m = (MockMsg *)mock_message_new(DBUS_MESSAGE_TYPE_SIGNAL);
    m->path = xstrdup(path);
    m->iface = xstrdup(iface);
    m->member = xstrdup(name);
    return (DBusMessage *)m;
}

static void mock_message_set_serial(DBusMessage *msg, uint32_t serial)
{
    if (msg) {
        ((MockMsg *)msg)->serial = serial;
    }
}

static void mock_message_set_reply_serial(DBusMessage *msg, uint32_t serial)
{
    if (msg) {
        ((MockMsg *)msg)->reply_serial = serial;
    }
}

static dbus_bool_t mock_message_set_destination(DBusMessage *msg, const char *dest)
{
    if (!msg) {
        return 0;
    }
    MockMsg *m = (MockMsg *)msg;
    free(m->dest);
    m->dest = xstrdup(dest);
    return 1;
}

static void mock_message_set_no_reply(DBusMessage *msg, dbus_bool_t no_reply)
{
    if (msg) {
        ((MockMsg *)msg)->no_reply = no_reply ? 1u : 0u;
    }
}

static void mock_message_unref(DBusMessage *msg)
{
    mock_msg_free((MockMsg *)msg);
}

static int mock_message_get_type(DBusMessage *msg)
{
    return msg ? ((MockMsg *)msg)->type : DBUS_MESSAGE_TYPE_INVALID;
}

static uint32_t mock_message_get_serial(DBusMessage *msg)
{
    return msg ? ((MockMsg *)msg)->serial : 0u;
}

static uint32_t mock_message_get_reply_serial(DBusMessage *msg)
{
    return msg ? ((MockMsg *)msg)->reply_serial : 0u;
}

static const char *mock_message_get_sender(DBusMessage *msg)
{
    return msg ? ((MockMsg *)msg)->sender : NULL;
}

static const char *mock_message_get_path(DBusMessage *msg)
{
    return msg ? ((MockMsg *)msg)->path : NULL;
}

static const char *mock_message_get_interface(DBusMessage *msg)
{
    return msg ? ((MockMsg *)msg)->iface : NULL;
}

static const char *mock_message_get_member(DBusMessage *msg)
{
    return msg ? ((MockMsg *)msg)->member : NULL;
}

static const char *mock_message_get_error_name(DBusMessage *msg)
{
    return msg ? ((MockMsg *)msg)->error_name : NULL;
}

static dbus_bool_t mock_message_iter_init(DBusMessage *msg, DBusMessageIter *iter)
{
    if (!msg || !iter) {
        return 0;
    }
    MockIterState st;
    st.owner = msg;
    st.index = 0;
    st.is_container = 0;
    st.pad = 0;
    iter_store(iter, &st);
    MockMsg *m = (MockMsg *)msg;
    return m->nargs > 0 ? 1u : 0u;
}

static int mock_message_iter_get_arg_type(DBusMessageIter *iter)
{
    if (!iter) {
        return DBUS_TYPE_INVALID;
    }
    MockIterState st;
    iter_load(iter, &st);
    MockVal *v = iter_current(&st);
    return v ? v->type : DBUS_TYPE_INVALID;
}

static int mock_message_iter_get_element_type(DBusMessageIter *iter)
{
    if (!iter) {
        return DBUS_TYPE_INVALID;
    }
    MockIterState st;
    iter_load(iter, &st);
    MockVal *v = iter_current(&st);
    if (!v || v->type != DBUS_TYPE_ARRAY) {
        return DBUS_TYPE_INVALID;
    }
    if (v->nkids > 0) {
        return v->kids[0]->type;
    }
    return DBUS_TYPE_INVALID;
}

static char *mock_message_iter_get_signature(DBusMessageIter *iter)
{
    if (!iter) {
        return NULL;
    }
    MockIterState st;
    iter_load(iter, &st);
    MockVal *v = iter_current(&st);
    if (!v) {
        return NULL;
    }
    SigBuf b;
    memset(&b, 0, sizeof(b));
    sig_add_value(v, &b);
    if (!b.s) {
        return xstrdup("");
    }
    return b.s;
}

static void mock_message_iter_get_basic(DBusMessageIter *iter, void *value)
{
    if (!iter || !value) {
        return;
    }
    MockIterState st;
    iter_load(iter, &st);
    MockVal *v = iter_current(&st);
    if (!v) {
        return;
    }
    switch (v->type) {
    case DBUS_TYPE_BYTE:
        *(uint8_t *)value = v->v.u8;
        break;
    case DBUS_TYPE_BOOLEAN:
        *(dbus_bool_t *)value = v->v.b ? 1u : 0u;
        break;
    case DBUS_TYPE_INT16:
        *(int16_t *)value = v->v.i16;
        break;
    case DBUS_TYPE_UINT16:
        *(uint16_t *)value = v->v.u16;
        break;
    case DBUS_TYPE_INT32:
        *(int32_t *)value = v->v.i32;
        break;
    case DBUS_TYPE_UINT32:
        *(uint32_t *)value = v->v.u32;
        break;
    case DBUS_TYPE_INT64:
        *(int64_t *)value = v->v.i64;
        break;
    case DBUS_TYPE_UINT64:
        *(uint64_t *)value = v->v.u64;
        break;
    case DBUS_TYPE_DOUBLE:
        *(double *)value = v->v.f64;
        break;
    case DBUS_TYPE_STRING:
    case DBUS_TYPE_OBJECT_PATH:
    case DBUS_TYPE_SIGNATURE:
        *(const char **)value = v->v.str ? v->v.str : "";
        break;
    case DBUS_TYPE_UNIX_FD:
        *(int *)value = v->v.fd;
        break;
    default:
        break;
    }
}

static void mock_message_iter_recurse(DBusMessageIter *iter, DBusMessageIter *sub)
{
    if (!sub) {
        return;
    }
    MockIterState st;
    memset(&st, 0, sizeof(st));
    if (iter) {
        MockIterState pst;
        iter_load(iter, &pst);
        MockVal *v = iter_current(&pst);
        if (v) {
            st.owner = v;
            st.index = 0;
            st.is_container = 1;
        }
    }
    iter_store(sub, &st);
}

static dbus_bool_t mock_message_iter_next(DBusMessageIter *iter)
{
    if (!iter) {
        return 0;
    }
    MockIterState st;
    iter_load(iter, &st);
    size_t n = iter_list_count(&st);
    if (st.index < n) {
        st.index++;
    }
    iter_store(iter, &st);
    return st.index < n ? 1u : 0u;
}

static void mock_message_iter_init_append(DBusMessage *msg, DBusMessageIter *iter)
{
    if (!iter) {
        return;
    }
    MockIterState st;
    st.owner = msg;
    st.index = 0;
    st.is_container = 0;
    st.pad = 0;
    iter_store(iter, &st);
}

static dbus_bool_t mock_message_iter_append_basic(
    DBusMessageIter *iter, int type, const void *value)
{
    if (!iter || !value) {
        return 0;
    }
    MockIterState st;
    iter_load(iter, &st);
    if (!st.owner) {
        return 0;
    }
    MockVal *v = (MockVal *)xcalloc(1, sizeof(*v));
    v->type = type;
    switch (type) {
    case DBUS_TYPE_BYTE:
        v->v.u8 = *(const uint8_t *)value;
        break;
    case DBUS_TYPE_BOOLEAN:
        v->v.b = (*(const dbus_bool_t *)value) ? 1u : 0u;
        break;
    case DBUS_TYPE_INT16:
        v->v.i16 = *(const int16_t *)value;
        break;
    case DBUS_TYPE_UINT16:
        v->v.u16 = *(const uint16_t *)value;
        break;
    case DBUS_TYPE_INT32:
        v->v.i32 = *(const int32_t *)value;
        break;
    case DBUS_TYPE_UINT32:
        v->v.u32 = *(const uint32_t *)value;
        break;
    case DBUS_TYPE_INT64:
        v->v.i64 = *(const int64_t *)value;
        break;
    case DBUS_TYPE_UINT64:
        v->v.u64 = *(const uint64_t *)value;
        break;
    case DBUS_TYPE_DOUBLE:
        v->v.f64 = *(const double *)value;
        break;
    case DBUS_TYPE_STRING:
    case DBUS_TYPE_OBJECT_PATH:
    case DBUS_TYPE_SIGNATURE: {
        const char *s = *(const char *const *)value;
        v->v.str = xstrdup(s ? s : "");
        break;
    }
    case DBUS_TYPE_UNIX_FD:
        v->v.fd = *(const int *)value;
        break;
    default:
        free(v);
        return 0;
    }
    iter_append(&st, v);
    return 1;
}

static dbus_bool_t mock_message_iter_open_container(
    DBusMessageIter *iter, int type, const char *contained_signature, DBusMessageIter *sub)
{
    if (!iter || !sub) {
        return 0;
    }
    MockIterState st;
    iter_load(iter, &st);
    if (!st.owner) {
        return 0;
    }
    MockVal *v = (MockVal *)xcalloc(1, sizeof(*v));
    v->type = type;
    v->declared_sig = xstrdup(contained_signature);
    iter_append(&st, v);
    MockIterState sst;
    sst.owner = v;
    sst.index = 0;
    sst.is_container = 1;
    sst.pad = 0;
    iter_store(sub, &sst);
    return 1;
}

static dbus_bool_t mock_message_iter_close_container(
    DBusMessageIter *iter, DBusMessageIter *sub)
{
    (void)iter;
    (void)sub;
    return 1;
}

static void mock_free(void *memory)
{
    free(memory);
}

/* ------------------------------------------------------------------ */
/* dlopen/dlsym interposer                                             */
/* ------------------------------------------------------------------ */

static int g_mock_handle_obj;

#define MOCK_SYMBOLS(X) \
    X("dbus_error_init", mock_error_init) \
    X("dbus_error_free", mock_error_free) \
    X("dbus_error_is_set", mock_error_is_set) \
    X("dbus_threads_init_default", mock_threads_init_default) \
    X("dbus_bus_get_private", mock_bus_get_private) \
    X("dbus_bus_register", mock_bus_register) \
    X("dbus_bus_get_unique_name", mock_bus_get_unique_name) \
    X("dbus_bus_request_name", mock_bus_request_name) \
    X("dbus_bus_release_name", mock_bus_release_name) \
    X("dbus_bus_add_match", mock_bus_add_match) \
    X("dbus_bus_remove_match", mock_bus_remove_match) \
    X("dbus_connection_open_private", mock_connection_open_private) \
    X("dbus_connection_set_exit_on_disconnect", mock_connection_set_exit_on_disconnect) \
    X("dbus_connection_close", mock_connection_close) \
    X("dbus_connection_unref", mock_connection_unref) \
    X("dbus_connection_get_unix_fd", mock_connection_get_unix_fd) \
    X("dbus_connection_read_write", mock_connection_read_write) \
    X("dbus_connection_read_write_dispatch", mock_connection_read_write_dispatch) \
    X("dbus_connection_pop_message", mock_connection_pop_message) \
    X("dbus_connection_get_dispatch_status", mock_connection_get_dispatch_status) \
    X("dbus_connection_send", mock_connection_send) \
    X("dbus_connection_flush", mock_connection_flush) \
    X("dbus_connection_send_with_reply_and_block", mock_connection_send_with_reply_and_block) \
    X("dbus_connection_get_is_connected", mock_connection_get_is_connected) \
    X("dbus_message_new_method_call", mock_message_new_method_call) \
    X("dbus_message_new_method_return", mock_message_new_method_return) \
    X("dbus_message_new_error", mock_message_new_error) \
    X("dbus_message_new_signal", mock_message_new_signal) \
    X("dbus_message_new", mock_message_new) \
    X("dbus_message_set_serial", mock_message_set_serial) \
    X("dbus_message_set_reply_serial", mock_message_set_reply_serial) \
    X("dbus_message_set_destination", mock_message_set_destination) \
    X("dbus_message_set_no_reply", mock_message_set_no_reply) \
    X("dbus_message_unref", mock_message_unref) \
    X("dbus_message_get_type", mock_message_get_type) \
    X("dbus_message_get_serial", mock_message_get_serial) \
    X("dbus_message_get_reply_serial", mock_message_get_reply_serial) \
    X("dbus_message_get_sender", mock_message_get_sender) \
    X("dbus_message_get_path", mock_message_get_path) \
    X("dbus_message_get_interface", mock_message_get_interface) \
    X("dbus_message_get_member", mock_message_get_member) \
    X("dbus_message_get_error_name", mock_message_get_error_name) \
    X("dbus_message_iter_init", mock_message_iter_init) \
    X("dbus_message_iter_get_arg_type", mock_message_iter_get_arg_type) \
    X("dbus_message_iter_get_element_type", mock_message_iter_get_element_type) \
    X("dbus_message_iter_get_signature", mock_message_iter_get_signature) \
    X("dbus_message_iter_get_basic", mock_message_iter_get_basic) \
    X("dbus_message_iter_recurse", mock_message_iter_recurse) \
    X("dbus_message_iter_next", mock_message_iter_next) \
    X("dbus_message_iter_init_append", mock_message_iter_init_append) \
    X("dbus_message_iter_append_basic", mock_message_iter_append_basic) \
    X("dbus_message_iter_open_container", mock_message_iter_open_container) \
    X("dbus_message_iter_close_container", mock_message_iter_close_container) \
    X("dbus_free", mock_free)

typedef struct MockSym {
    const char *name;
    void *addr;
} MockSym;

#define SYM_ENTRY(name, fn) { name, (void *)(fn) },
static const MockSym g_mock_syms[] = {
    MOCK_SYMBOLS(SYM_ENTRY)
};
#undef SYM_ENTRY

__attribute__((no_sanitize("address", "undefined")))
static int raw_streq(const char *a, const char *b)
{
    while (*a && *a == *b) {
        a++;
        b++;
    }
    return *a == *b;
}

typedef void *(*RealDlsymFn)(void *, const char *);
typedef void *(*RealDlopenFn)(const char *, int);
static RealDlsymFn g_real_dlsym_fn;
static RealDlopenFn g_real_dlopen_fn;

__attribute__((no_sanitize("address", "undefined")))
static RealDlsymFn get_real_dlsym(void)
{
    if (!g_real_dlsym_fn) {
        void *p = dlvsym(RTLD_NEXT, "dlsym", "GLIBC_2.34");
        if (!p) {
            p = dlvsym(RTLD_NEXT, "dlsym", "GLIBC_2.2.5");
        }
        union {
            void *p;
            RealDlsymFn f;
        } u;
        u.p = p;
        g_real_dlsym_fn = u.f;
    }
    return g_real_dlsym_fn;
}

__attribute__((no_sanitize("address", "undefined")))
static RealDlopenFn get_real_dlopen(void)
{
    if (!g_real_dlopen_fn) {
        void *p = dlvsym(RTLD_NEXT, "dlopen", "GLIBC_2.34");
        if (!p) {
            p = dlvsym(RTLD_NEXT, "dlopen", "GLIBC_2.2.5");
        }
        union {
            void *p;
            RealDlopenFn f;
        } u;
        u.p = p;
        g_real_dlopen_fn = u.f;
    }
    return g_real_dlopen_fn;
}

__attribute__((no_sanitize("address", "undefined")))
void *dlopen(const char *filename, int flags)
{
    if (filename &&
        (raw_streq(filename, "libdbus-1.so.3") || raw_streq(filename, "libdbus-1.so"))) {
        return &g_mock_handle_obj;
    }
    RealDlopenFn real = get_real_dlopen();
    return real ? real(filename, flags) : NULL;
}

__attribute__((no_sanitize("address", "undefined")))
void *dlsym(void *handle, const char *symbol)
{
    for (size_t i = 0; i < sizeof(g_mock_syms) / sizeof(g_mock_syms[0]); i++) {
        if (raw_streq(g_mock_syms[i].name, symbol)) {
            return g_mock_syms[i].addr;
        }
    }
    RealDlsymFn real = get_real_dlsym();
    return real ? real(handle, symbol) : NULL;
}

/* ------------------------------------------------------------------ */
/* TLV builder helpers                                                 */
/* ------------------------------------------------------------------ */

typedef struct TlvBuf {
    uint8_t *data;
    size_t len;
    size_t cap;
} TlvBuf;

static void tb_init(TlvBuf *b)
{
    memset(b, 0, sizeof(*b));
}

static void tb_free(TlvBuf *b)
{
    free(b->data);
    memset(b, 0, sizeof(*b));
}

static void tb_bytes(TlvBuf *b, const void *src, size_t n)
{
    if (b->len + n > b->cap) {
        size_t nc = b->cap ? b->cap * 2 : 64;
        while (nc < b->len + n) {
            nc *= 2;
        }
        uint8_t *nd = (uint8_t *)xmalloc(nc);
        if (b->data) {
            memcpy(nd, b->data, b->len);
            free(b->data);
        }
        b->data = nd;
        b->cap = nc;
    }
    if (n > 0) {
        memcpy(b->data + b->len, src, n);
        b->len += n;
    }
}

static void tb_u8(TlvBuf *b, uint8_t v)
{
    tb_bytes(b, &v, 1);
}

static void tb_u16(TlvBuf *b, uint16_t v)
{
    uint8_t x[2] = { (uint8_t)(v & 0xffu), (uint8_t)((v >> 8) & 0xffu) };
    tb_bytes(b, x, 2);
}

static void tb_u32(TlvBuf *b, uint32_t v)
{
    uint8_t x[4] = {
        (uint8_t)(v & 0xffu), (uint8_t)((v >> 8) & 0xffu),
        (uint8_t)((v >> 16) & 0xffu), (uint8_t)((v >> 24) & 0xffu)
    };
    tb_bytes(b, x, 4);
}

static void tb_u64(TlvBuf *b, uint64_t v)
{
    uint8_t x[8];
    for (int i = 0; i < 8; i++) {
        x[i] = (uint8_t)((v >> (i * 8)) & 0xffu);
    }
    tb_bytes(b, x, 8);
}

static void tb_raw_str(TlvBuf *b, uint8_t tag, const char *s, size_t n)
{
    tb_u8(b, tag);
    tb_u32(b, (uint32_t)n);
    tb_bytes(b, s, n);
}

static void tb_str(TlvBuf *b, uint8_t tag, const char *s)
{
    tb_raw_str(b, tag, s, strlen(s));
}

static void tb_variant_u32(TlvBuf *b, uint32_t v)
{
    tb_u8(b, ARTERY_DBUS_TAG_VARIANT);
    tb_u32(b, 1);
    tb_u8(b, 'u');
    tb_u8(b, ARTERY_DBUS_TAG_U32);
    tb_u32(b, v);
}

static void build_all_tags(TlvBuf *b)
{
    /* BYTE */
    tb_u8(b, ARTERY_DBUS_TAG_BYTE);
    tb_u8(b, 0xab);
    /* BOOL */
    tb_u8(b, ARTERY_DBUS_TAG_BOOL);
    tb_u8(b, 1);
    /* I16 */
    tb_u8(b, ARTERY_DBUS_TAG_I16);
    tb_u16(b, 0x8236);
    /* U16 */
    tb_u8(b, ARTERY_DBUS_TAG_U16);
    tb_u16(b, 0x1234);
    /* I32 */
    tb_u8(b, ARTERY_DBUS_TAG_I32);
    tb_u32(b, 0xfedcba98u);
    /* U32 */
    tb_u8(b, ARTERY_DBUS_TAG_U32);
    tb_u32(b, 0x89abcdefu);
    /* I64 */
    tb_u8(b, ARTERY_DBUS_TAG_I64);
    tb_u64(b, 0x0123456789abcdefull);
    /* U64 */
    tb_u8(b, ARTERY_DBUS_TAG_U64);
    tb_u64(b, 0xfedcba9876543210ull);
    /* F64 */
    double d = 3.14159265358979323846;
    uint64_t bits = 0;
    memcpy(&bits, &d, sizeof(bits));
    tb_u8(b, ARTERY_DBUS_TAG_F64);
    tb_u64(b, bits);
    /* STR */
    tb_str(b, ARTERY_DBUS_TAG_STR, "hello world");
    /* PATH */
    tb_str(b, ARTERY_DBUS_TAG_PATH, "/org/example/Obj");
    /* SIG */
    tb_str(b, ARTERY_DBUS_TAG_SIG, "a{sv}si");
    /* UNIX_FD (fd=0 so decode's saved fd value matches the encoded index 0) */
    tb_u8(b, ARTERY_DBUS_TAG_UNIX_FD);
    tb_u32(b, 0);
    /* VARIANT */
    tb_variant_u32(b, 0xcafebabeu);
    /* ARRAY */
    tb_u8(b, ARTERY_DBUS_TAG_ARRAY);
    tb_u32(b, 1);
    tb_u8(b, 'u');
    tb_u32(b, 2);
    tb_u8(b, ARTERY_DBUS_TAG_U32);
    tb_u32(b, 7);
    tb_u8(b, ARTERY_DBUS_TAG_U32);
    tb_u32(b, 8);
    /* STRUCT */
    tb_u8(b, ARTERY_DBUS_TAG_STRUCT);
    tb_u32(b, 2);
    tb_u8(b, ARTERY_DBUS_TAG_U32);
    tb_u32(b, 99);
    tb_str(b, ARTERY_DBUS_TAG_STR, "st");
    /* DICT */
    tb_u8(b, ARTERY_DBUS_TAG_DICT);
    tb_str(b, ARTERY_DBUS_TAG_STR, "k");
    tb_u8(b, ARTERY_DBUS_TAG_U32);
    tb_u32(b, 42);
}

static void build_nested_variants(TlvBuf *b, int depth)
{
    if (depth == 0) {
        tb_u8(b, ARTERY_DBUS_TAG_U32);
        tb_u32(b, 0x11223344u);
        return;
    }
    tb_u8(b, ARTERY_DBUS_TAG_VARIANT);
    tb_u32(b, 1);
    if (depth == 1) {
        tb_u8(b, 'u');
        build_nested_variants(b, 0);
    } else {
        tb_u8(b, 'v');
        build_nested_variants(b, depth - 1);
    }
}

static ArteryDbus *open_bus(char *err, size_t err_cap)
{
    memset(err, 0, err_cap);
    ArteryDbus *bus = artery_dbus_open(ARTERY_DBUS_BUS_SESSION, err, err_cap);
    CHECK(bus != NULL);
    CHECK(g_last_conn != NULL);
    return bus;
}

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

static void test_available_and_open(void)
{
    reset_mock();
    CHECK(artery_dbus_available() == 1);

    char err[256];
    reset_mock();
    ArteryDbus *bus = artery_dbus_open(ARTERY_DBUS_BUS_SESSION, err, sizeof(err));
    CHECK(bus != NULL);
    CHECK(g_last_bus_type == DBUS_BUS_SESSION);
    CHECK(err[0] == '\0');
    CHECK(artery_dbus_event_fd(bus) >= 0);
    CHECK(artery_dbus_unix_fd(bus) == -1);
    artery_dbus_close(bus);
    CHECK(g_last_conn == NULL);

    reset_mock();
    bus = artery_dbus_open(ARTERY_DBUS_BUS_SYSTEM, err, sizeof(err));
    CHECK(bus != NULL);
    CHECK(g_last_bus_type == DBUS_BUS_SYSTEM);
    artery_dbus_close(bus);

    /* Invalid bus kind: legacy falls back to session; hardened revisions may
     * reject it. Either path must not crash or leak. */
    reset_mock();
    bus = artery_dbus_open(12345, err, sizeof(err));
    if (bus != NULL) {
        CHECK(g_last_bus_type == DBUS_BUS_SESSION);
        artery_dbus_close(bus);
    } else {
        CHECK(err[0] != '\0');
    }

    /* Bus open failure propagates the mock error message. */
    reset_mock();
    g_fail_bus_get = 1;
    memset(err, 0, sizeof(err));
    bus = artery_dbus_open(ARTERY_DBUS_BUS_SESSION, err, sizeof(err));
    CHECK(bus == NULL);
    CHECK(strstr(err, "mock bus unavailable") != NULL);

    /* Private bus open: empty address rejected before libdbus call. */
    reset_mock();
    memset(err, 0, sizeof(err));
    bus = artery_dbus_open_private(NULL, err, sizeof(err));
    CHECK(bus == NULL);
    CHECK(strstr(err, "empty dbus address") != NULL);
    memset(err, 0, sizeof(err));
    bus = artery_dbus_open_private("", err, sizeof(err));
    CHECK(bus == NULL);
    CHECK(strstr(err, "empty dbus address") != NULL);
    CHECK(g_open_private_calls == 0);

    /* Private open success and failure paths. */
    reset_mock();
    memset(err, 0, sizeof(err));
    bus = artery_dbus_open_private("unix:path=/tmp/mockbus", err, sizeof(err));
    CHECK(bus != NULL);
    CHECK(g_open_private_calls == 1);
    artery_dbus_close(bus);

    reset_mock();
    g_fail_open_private = 1;
    memset(err, 0, sizeof(err));
    bus = artery_dbus_open_private("unix:path=/tmp/mockbus", err, sizeof(err));
    CHECK(bus == NULL);
    CHECK(strstr(err, "mock private open failed") != NULL);
}

static void test_tlv_roundtrip_all_tags(void)
{
    reset_mock();
    char err[256];
    ArteryDbus *bus = open_bus(err, sizeof(err));

    TlvBuf body;
    tb_init(&body);
    build_all_tags(&body);

    /* Tag INVALID (0) cannot be encoded by design; all 17 encodable tags
     * (BYTE..DICT) are covered in this single body. */
    int fds[1] = { 0 };
    CHECK(artery_dbus_emit_signal(bus, NULL, "/org/example/Path", "org.example.Iface",
        "Signal", body.data, body.len, 17, fds, 1) == 0);
    CHECK(pending_count() == 1);
    CHECK(artery_dbus_dispatch(bus, 0) == 1);
    CHECK(pending_count() == 0);

    ArteryDbusEvent ev;
    uint8_t out[4096];
    memset(&ev, 0, sizeof(ev));
    memset(out, 0, sizeof(out));
    CHECK(artery_dbus_poll_event(bus, &ev, out, sizeof(out)) == 1);
    CHECK(ev.kind == ARTERY_DBUS_EVENT_SIGNAL);
    CHECK(strcmp(ev.path, "/org/example/Path") == 0);
    CHECK(strcmp(ev.iface, "org.example.Iface") == 0);
    CHECK(strcmp(ev.member, "Signal") == 0);
    CHECK(ev.body_len == (uint32_t)body.len);
    CHECK(memcmp(out, body.data, body.len) == 0);
    /* UNIX_FD arg was value 0; do not close stdin. */
    CHECK(ev.fd_count <= ARTERY_DBUS_MAX_FDS);

    /* Empty event ring returns 0 and no event. */
    CHECK(artery_dbus_poll_event(bus, &ev, out, sizeof(out)) == 0);

    artery_dbus_close(bus);
    tb_free(&body);
}

static void test_invalid_tag_and_nesting(void)
{
    reset_mock();
    char err[256];
    ArteryDbus *bus = open_bus(err, sizeof(err));

    /* Decode of an unknown libdbus argument type produces TAG_INVALID. */
    MockMsg *raw = (MockMsg *)mock_message_new(DBUS_MESSAGE_TYPE_METHOD_CALL);
    raw->path = xstrdup("/p");
    raw->iface = xstrdup("i.f");
    raw->member = xstrdup("M");
    MockVal *unknown = (MockVal *)xcalloc(1, sizeof(*unknown));
    unknown->type = 99;
    mock_msg_push(raw, unknown);
    CHECK(mock_connection_send((DBusConnection *)g_last_conn, (DBusMessage *)raw, NULL) == 1);
    mock_message_unref((DBusMessage *)raw);

    CHECK(artery_dbus_dispatch(bus, 0) == 1);
    ArteryDbusEvent ev;
    uint8_t out[64];
    memset(&ev, 0, sizeof(ev));
    CHECK(artery_dbus_poll_event(bus, &ev, out, sizeof(out)) == 1);
    CHECK(ev.body_len == 1);
    CHECK(out[0] == ARTERY_DBUS_TAG_INVALID);

    /* TAG_INVALID cannot be encoded back: encode fails cleanly. */
    uint8_t bad_body[1] = { ARTERY_DBUS_TAG_INVALID };
    CHECK(artery_dbus_send_reply(bus, ":1.1", 9, bad_body, sizeof(bad_body), 1, NULL, 0) == -1);
    CHECK(pending_count() == 0);

    /* Depth 16 (== ARTERY_DBUS_MAX_NEST) is accepted and round-trips. */
    TlvBuf ok;
    tb_init(&ok);
    build_nested_variants(&ok, ARTERY_DBUS_MAX_NEST);
    CHECK(artery_dbus_emit_signal(bus, NULL, "/p", "i.f", "Deep", ok.data, ok.len, 1, NULL, 0) == 0);
    CHECK(artery_dbus_dispatch(bus, 0) == 1);
    memset(&ev, 0, sizeof(ev));
    uint8_t deep_out[1024];
    CHECK(artery_dbus_poll_event(bus, &ev, deep_out, sizeof(deep_out)) == 1);
    CHECK(ev.body_len == (uint32_t)ok.len);
    CHECK(memcmp(deep_out, ok.data, ok.len) == 0);
    tb_free(&ok);

    /* Depth 17 (> MAX_NEST) is rejected before any message is queued. */
    TlvBuf too_deep;
    tb_init(&too_deep);
    build_nested_variants(&too_deep, ARTERY_DBUS_MAX_NEST + 1);
    CHECK(artery_dbus_emit_signal(bus, NULL, "/p", "i.f", "TooDeep",
        too_deep.data, too_deep.len, 1, NULL, 0) == -1);
    CHECK(pending_count() == 0);
    tb_free(&too_deep);

    artery_dbus_close(bus);
}

static void test_embedded_nul(void)
{
    reset_mock();
    char err[256];
    ArteryDbus *bus = open_bus(err, sizeof(err));

    TlvBuf body;
    tb_init(&body);
    static const char with_nul[5] = { 'a', 'b', '\0', 'c', 'd' };
    tb_raw_str(&body, ARTERY_DBUS_TAG_STR, with_nul, sizeof(with_nul));

    int rc = artery_dbus_emit_signal(bus, NULL, "/p", "i.f", "Str",
        body.data, body.len, 1, NULL, 0);
    if (rc != 0) {
        /* Hardened codec rejects embedded NUL up-front. */
        CHECK(rc == -1);
        CHECK(pending_count() == 0);
    } else {
        /* Legacy mock truncates at NUL; ensure decode never overreads. */
        CHECK(pending_count() == 1);
        CHECK(artery_dbus_dispatch(bus, 0) == 1);
        ArteryDbusEvent ev;
        uint8_t out[64];
        memset(&ev, 0, sizeof(ev));
        CHECK(artery_dbus_poll_event(bus, &ev, out, sizeof(out)) == 1);
        CHECK(ev.body_len < (uint32_t)body.len);
        CHECK(ev.body_len >= 1);
        CHECK(out[0] == ARTERY_DBUS_TAG_STR);
    }
    artery_dbus_close(bus);
    tb_free(&body);
}

static void test_body_overflow_fd_cleanup(void)
{
    reset_mock();
    char err[256];
    ArteryDbus *bus = open_bus(err, sizeof(err));

    int pfd[2];
    CHECK(pipe(pfd) == 0);
    int fds[1] = { pfd[0] };

    TlvBuf body;
    tb_init(&body);
    tb_u8(&body, ARTERY_DBUS_TAG_UNIX_FD);
    tb_u32(&body, 0);
    size_t huge_len = ARTERY_DBUS_MAX_BODY + 4096;
    tb_u8(&body, ARTERY_DBUS_TAG_STR);
    tb_u32(&body, (uint32_t)huge_len);
    uint8_t *huge = (uint8_t *)xmalloc(huge_len);
    memset(huge, 'A', huge_len);
    tb_bytes(&body, huge, huge_len);
    free(huge);

    CHECK(artery_dbus_emit_signal(bus, NULL, "/p", "i.f", "Huge",
        body.data, body.len, 2, fds, 1) == 0);
    CHECK(pending_count() == 1);
    CHECK(artery_dbus_dispatch(bus, 0) == 1);
    CHECK(pending_count() == 0);

    ArteryDbusEvent ev;
    uint8_t out[64];
    memset(&ev, 0, sizeof(ev));
    memset(out, 0, sizeof(out));
    CHECK(artery_dbus_poll_event(bus, &ev, out, sizeof(out)) == 1);
    CHECK(ev.kind == ARTERY_DBUS_EVENT_SIGNAL);
    CHECK(ev.body_len == 0);

    /* The event either owns the fd in ev.fds[] or the decoder already
     * cleaned it up on overflow. Close whatever is still live exactly once. */
    int closed_fd0 = 0;
    for (uint32_t i = 0; i < ev.fd_count && i < ARTERY_DBUS_MAX_FDS; i++) {
        int fd = ev.fds[i];
        if (fd > 2) {
            if (fd == pfd[0]) {
                closed_fd0 = 1;
            }
            close(fd);
        }
    }
    if (!closed_fd0 && fcntl(pfd[0], F_GETFD) >= 0) {
        close(pfd[0]);
    }
    close(pfd[1]);
    artery_dbus_close(bus);
    tb_free(&body);

    /* Queued events still holding an fd must have it closed by bus close. */
    reset_mock();
    bus = open_bus(err, sizeof(err));
    CHECK(pipe(pfd) == 0);
    fds[0] = pfd[0];
    TlvBuf fdbody;
    tb_init(&fdbody);
    tb_u8(&fdbody, ARTERY_DBUS_TAG_UNIX_FD);
    tb_u32(&fdbody, 0);
    CHECK(artery_dbus_emit_signal(bus, NULL, "/p", "i.f", "Fd",
        fdbody.data, fdbody.len, 1, fds, 1) == 0);
    CHECK(artery_dbus_dispatch(bus, 0) == 1);
    /* Do not poll: the fd remains owned by the event ring. */
    artery_dbus_close(bus);
    CHECK(fcntl(pfd[0], F_GETFD) < 0 && errno == EBADF);
    close(pfd[1]);
    tb_free(&fdbody);
}

static void test_null_body_and_invalid_params(void)
{
    reset_mock();
    char err[256];
    ArteryDbus *bus = open_bus(err, sizeof(err));

    /* body_tlv == NULL with arg_count > 0: legacy treats as empty body;
     * hardened revisions may reject. Verify both shapes. */
    int rc = artery_dbus_send_reply(bus, ":1.1", 42, NULL, 0, 3, NULL, 0);
    if (rc == 0) {
        CHECK(pending_count() == 1);
        MockMsg *m = pending_at(0);
        CHECK(m != NULL);
        CHECK(m->type == DBUS_MESSAGE_TYPE_METHOD_RETURN);
        CHECK(m->reply_serial == 42);
        CHECK(m->no_reply == 1);
        CHECK(m->nargs == 0);
        CHECK(artery_dbus_dispatch(bus, 0) == 1);
        ArteryDbusEvent ev;
        uint8_t out[16];
        memset(&ev, 0, sizeof(ev));
        CHECK(artery_dbus_poll_event(bus, &ev, out, sizeof(out)) == 1);
        CHECK(ev.kind == ARTERY_DBUS_EVENT_REPLY);
        CHECK(ev.reply_serial == 42);
        CHECK(ev.body_len == 0);
    } else {
        CHECK(rc == -1);
        CHECK(pending_count() == 0);
    }

    /* Invalid calling parameters. */
    CHECK(artery_dbus_emit_signal(NULL, NULL, "/p", "i.f", "M", NULL, 0, 0, NULL, 0) == -1);
    CHECK(artery_dbus_emit_signal(bus, NULL, NULL, "i.f", "M", NULL, 0, 0, NULL, 0) == -1);
    CHECK(artery_dbus_emit_signal(bus, NULL, "/p", NULL, "M", NULL, 0, 0, NULL, 0) == -1);
    CHECK(artery_dbus_emit_signal(bus, NULL, "/p", "i.f", NULL, NULL, 0, 0, NULL, 0) == -1);
    CHECK(artery_dbus_call(NULL, "d", "/p", "i.f", "M", NULL, 0, 0, NULL, 0, 0,
        NULL, NULL, 0) == -1);

    artery_dbus_close(bus);
}

static void test_release_name_and_send_errors(void)
{
    reset_mock();
    char err[256];
    ArteryDbus *bus = open_bus(err, sizeof(err));

    CHECK(artery_dbus_release_name(NULL, "org.example.Name") == -1);
    CHECK(artery_dbus_release_name(bus, NULL) == -1);
    CHECK(g_release_calls == 0);

    g_release_name_rc = 1;
    int rc = artery_dbus_release_name(bus, "org.example.Name");
    CHECK(g_release_calls == 1);
    CHECK(strcmp(g_last_release_name, "org.example.Name") == 0);
    CHECK(rc == 1 || rc == 0);

    g_release_name_rc = 2;
    rc = artery_dbus_release_name(bus, "org.example.Other");
    CHECK(g_release_calls == 2);
    CHECK(rc == 2 || rc == 0);

    g_name_error = 1;
    rc = artery_dbus_release_name(bus, "org.example.Name");
    CHECK(rc == -1);
    g_name_error = 0;
    rc = artery_dbus_release_name(bus, "org.example.Name");
    CHECK(rc == 2 || rc == 0);

    /* request_name / add_match / remove_match error checks. */
    CHECK(artery_dbus_request_name(NULL, "n", 0) == -1);
    CHECK(artery_dbus_request_name(bus, NULL, 0) == -1);
    g_name_error = 1;
    CHECK(artery_dbus_request_name(bus, "org.example.Name", 1) == -1);
    g_name_error = 0;
    g_request_name_rc = 4;
    CHECK(artery_dbus_request_name(bus, "org.example.Name", 1) == 4);
    CHECK(artery_dbus_add_match(bus, "type='signal'") == 0);
    g_match_error = 1;
    CHECK(artery_dbus_add_match(bus, "type='signal'") == -1);
    CHECK(artery_dbus_remove_match(bus, "type='signal'") == -1);
    g_match_error = 0;
    CHECK(artery_dbus_remove_match(bus, "type='signal'") == 0);
    CHECK(artery_dbus_add_match(bus, NULL) == -1);

    /* unique_name returns the mock unique name. */
    char name[64];
    int32_t nlen = artery_dbus_unique_name(bus, name, sizeof(name));
    CHECK(nlen == 5 && strcmp(name, ":1.42") == 0);
    CHECK(artery_dbus_unique_name(NULL, name, sizeof(name)) == -1);
    CHECK(artery_dbus_unique_name(bus, name, 0) == -1);

    /* send_reply NULL / 0-serial contract and success path. */
    CHECK(artery_dbus_send_reply(NULL, "d", 1, NULL, 0, 0, NULL, 0) == 0);
    CHECK(artery_dbus_send_reply(bus, "d", 0, NULL, 0, 0, NULL, 0) == 0);
    CHECK(pending_count() == 0);

    CHECK(artery_dbus_send_reply(bus, ":1.7", 7, NULL, 0, 0, NULL, 0) == 0);
    CHECK(pending_count() == 1);
    MockMsg *m = pending_at(0);
    CHECK(m != NULL);
    CHECK(m->type == DBUS_MESSAGE_TYPE_METHOD_RETURN);
    CHECK(m->reply_serial == 7);
    CHECK(m->dest && strcmp(m->dest, ":1.7") == 0);
    CHECK(m->no_reply == 1);
    CHECK(artery_dbus_dispatch(bus, 0) == 1);
    ArteryDbusEvent ev;
    uint8_t out[8];
    memset(&ev, 0, sizeof(ev));
    CHECK(artery_dbus_poll_event(bus, &ev, out, sizeof(out)) == 1);
    CHECK(ev.kind == ARTERY_DBUS_EVENT_REPLY);
    CHECK(ev.reply_serial == 7);

    /* send_error NULL / 0-serial / missing-name contract and success path. */
    CHECK(artery_dbus_send_error(NULL, "d", 1, "org.example.E", "msg") == 0);
    CHECK(artery_dbus_send_error(bus, "d", 0, "org.example.E", "msg") == 0);
    CHECK(artery_dbus_send_error(bus, "d", 1, NULL, "msg") == 0);
    CHECK(pending_count() == 0);

    CHECK(artery_dbus_send_error(bus, ":1.8", 8, "org.example.Error", "boom") == 0);
    CHECK(pending_count() == 1);
    m = pending_at(0);
    CHECK(m != NULL);
    CHECK(m->type == DBUS_MESSAGE_TYPE_ERROR);
    CHECK(m->reply_serial == 8);
    CHECK(m->dest && strcmp(m->dest, ":1.8") == 0);
    CHECK(m->error_name && strcmp(m->error_name, "org.example.Error") == 0);
    CHECK(m->no_reply == 1);
    CHECK(artery_dbus_dispatch(bus, 0) == 1);
    memset(&ev, 0, sizeof(ev));
    CHECK(artery_dbus_poll_event(bus, &ev, out, sizeof(out)) == 1);
    CHECK(ev.kind == ARTERY_DBUS_EVENT_ERROR);
    CHECK(ev.reply_serial == 8);
    CHECK(strcmp(ev.error_name, "org.example.Error") == 0);

    /* Error message with NULL detail body still sends cleanly. */
    CHECK(artery_dbus_send_error(bus, "", 9, "org.example.Error", NULL) == 0);
    CHECK(pending_count() == 1);
    artery_dbus_close(bus);
    CHECK(g_last_conn == NULL);
}

int main(void)
{
    test_available_and_open();
    test_tlv_roundtrip_all_tags();
    test_invalid_tag_and_nesting();
    test_embedded_nul();
    test_body_overflow_fd_cleanup();
    test_null_body_and_invalid_params();
    test_release_name_and_send_errors();
    printf("c_dbus_tlv_asan: ALL TESTS PASSED\n");
    return 0;
}
