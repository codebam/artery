/*
 * SPDX-License-Identifier: MIT
 *
 * Tiny X11 XDND v5 drag source for the XDND -> Wayland copy test.
 * It advertises XdndAware support on its window, claims XdndSelection, finds
 * the compositor's XdndAware target window, performs Enter/Position/Drop (or
 * Leave/abrupt disconnect), serves SelectionRequest with synthetic bytes, and
 * reports the XdndStatus/XdndFinished replies it received. No real files are
 * read or written; URIs are synthetic strings.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include <X11/Xatom.h>
#include <X11/Xlib.h>
#include <X11/Xutil.h>

#define MAX_OFFER_TYPES 8

struct atoms {
    Atom aware;
    Atom enter;
    Atom position;
    Atom status;
    Atom drop;
    Atom finished;
    Atom leave;
    Atom selection;
    Atom type_list;
    Atom action_copy;
    Atom action_move;
    Atom utf8;
    Atom plain_utf8;
    Atom plain;
    Atom string;
    Atom uri_list;
    Atom targets;
};

struct ctx {
    Display *dpy;
    Window root;
    Window win;
    Window target;
    struct atoms a;
    Atom offered[MAX_OFFER_TYPES];
    int n_offered;
    const char *payload;
    size_t payload_len;
    int has_list;
    int status_count;
    int finished_count;
    int finished_accepted;
    int finished_action_copy;
    int selection_requests;
    int mapped;
    const char *mode;
    const char *hold_file;
    const char *start_file;
};

static long long now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000LL + (long long)(ts.tv_nsec / 1000000LL);
}

static int file_exists(const char *path) {
    return path && access(path, F_OK) == 0;
}

static void print_hex(const unsigned char *data, size_t len) {
    for (size_t i = 0; i < len; i++) printf("%02x", data[i]);
}

static void send_msg(struct ctx *c, Window target, XEvent *ev) {
    long mask = (target == c->root) ? (SubstructureRedirectMask | SubstructureNotifyMask) : NoEventMask;
    XSendEvent(c->dpy, target, False, mask, ev);
    XFlush(c->dpy);
}

static void send_client_msg(struct ctx *c, Window target, Atom type, long l0, long l1, long l2, long l3, long l4) {
    XEvent ev;
    memset(&ev, 0, sizeof(ev));
    ev.xclient.type = ClientMessage;
    ev.xclient.display = c->dpy;
    ev.xclient.window = target;
    ev.xclient.message_type = type;
    ev.xclient.format = 32;
    ev.xclient.data.l[0] = l0;
    ev.xclient.data.l[1] = l1;
    ev.xclient.data.l[2] = l2;
    ev.xclient.data.l[3] = l3;
    ev.xclient.data.l[4] = l4;
    send_msg(c, target, &ev);
}

static void send_enter(struct ctx *c) {
    long version_flags = (5L << 24) | (c->has_list ? 1L : 0L);
    long t0 = c->n_offered > 0 ? (long)c->offered[0] : 0L;
    long t1 = c->n_offered > 1 ? (long)c->offered[1] : 0L;
    long t2 = c->n_offered > 2 ? (long)c->offered[2] : 0L;
    send_client_msg(c, c->target, c->a.enter, (long)c->win, version_flags, t0, t1, t2);
    printf("enter-sent types=%d list=%d\n", c->n_offered, c->has_list);
}

static void send_position(struct ctx *c, int x, int y) {
    long packed = ((long)(x & 0xffff) & 0xffffL) | (((long)(y & 0xffff) & 0xffffL) << 16);
    send_client_msg(c, c->target, c->a.position, (long)c->win, 0L, packed, (long)CurrentTime, (long)c->a.action_copy);
}

static void send_drop(struct ctx *c) {
    send_client_msg(c, c->target, c->a.drop, (long)c->win, 0L, (long)CurrentTime, 0L, 0L);
    printf("drop-sent\n");
}

static void send_leave(struct ctx *c) {
    send_client_msg(c, c->target, c->a.leave, (long)c->win, 0L, 0L, 0L, 0L);
    printf("leave-sent\n");
}

static void answer_selection_request(struct ctx *c, XSelectionRequestEvent *req) {
    XEvent rep;
    memset(&rep, 0, sizeof(rep));
    rep.xselection.type = SelectionNotify;
    rep.xselection.display = c->dpy;
    rep.xselection.requestor = req->requestor;
    rep.xselection.selection = req->selection;
    rep.xselection.target = req->target;
    rep.xselection.time = req->time;
    Atom prop = req->property != None ? req->property : req->target;
    rep.xselection.property = None;

    if (req->selection != c->a.selection) {
        XSendEvent(c->dpy, req->requestor, False, NoEventMask, &rep);
        XFlush(c->dpy);
        return;
    }
    if (req->target == c->a.targets) {
        Atom list[16];
        int n = 0;
        list[n++] = c->a.targets;
        for (int i = 0; i < c->n_offered; i++) list[n++] = c->offered[i];
        XChangeProperty(c->dpy, req->requestor, prop, XA_ATOM, 32, PropModeReplace,
                        (unsigned char *)list, n);
        rep.xselection.property = prop;
        printf("selection-request mime=TARGETS bytes=%d\n", n * 4);
    } else {
        int found = 0;
        for (int i = 0; i < c->n_offered; i++) {
            if (c->offered[i] == req->target) { found = 1; break; }
        }
        if (!found) {
            printf("selection-request mime=unsupported\n");
        } else {
            XChangeProperty(c->dpy, req->requestor, prop, req->target, 8, PropModeReplace,
                            (const unsigned char *)c->payload, (int)c->payload_len);
            rep.xselection.property = prop;
            char *name = XGetAtomName(c->dpy, req->target);
            printf("selection-request mime=%s bytes=%zu\n", name ? name : "?", c->payload_len);
            if (name) XFree(name);
        }
    }
    XSendEvent(c->dpy, req->requestor, False, NoEventMask, &rep);
    XFlush(c->dpy);
}

static void handle_event(struct ctx *c, XEvent *ev) {
    if (ev->type == MapNotify && ev->xmap.window == c->win) {
        c->mapped = 1;
    } else if (ev->type == SelectionClear) {
        printf("selection-cleared\n");
    } else if (ev->type == SelectionRequest) {
        c->selection_requests++;
        answer_selection_request(c, &ev->xselectionrequest);
    } else if (ev->type == ClientMessage) {
        if (ev->xclient.message_type == c->a.status) {
            c->status_count++;
            long flags = ev->xclient.data.l[1];
            long action = ev->xclient.data.l[4];
            const char *an = "none";
            if ((Atom)action == c->a.action_copy) an = "copy";
            else if ((Atom)action == c->a.action_move) an = "move";
            printf("status %d action=%s flags=%ld\n", c->status_count, an, flags);
            fflush(stdout);
        } else if (ev->xclient.message_type == c->a.finished) {
            c->finished_count++;
            long flags = ev->xclient.data.l[1];
            long action = ev->xclient.data.l[2];
            c->finished_accepted = (flags & 1L) ? 1 : 0;
            c->finished_action_copy = ((Atom)action == c->a.action_copy) ? 1 : 0;
            printf("finished-event accepted=%d action=%s\n", c->finished_accepted,
                   c->finished_action_copy ? "copy" : "none");
            fflush(stdout);
        }
    }
}

static void pump_ms(struct ctx *c, int timeout_ms) {
    while (XPending(c->dpy) > 0) {
        XEvent ev;
        XNextEvent(c->dpy, &ev);
        handle_event(c, &ev);
    }
    if (timeout_ms <= 0) return;
    int fd = ConnectionNumber(c->dpy);
    struct pollfd pfd;
    pfd.fd = fd;
    pfd.events = POLLIN;
    pfd.revents = 0;
    int pr = poll(&pfd, 1, timeout_ms);
    if (pr > 0) {
        while (XPending(c->dpy) > 0) {
            XEvent ev;
            XNextEvent(c->dpy, &ev);
            handle_event(c, &ev);
        }
    }
}

static int wait_for_status(struct ctx *c, int want, int timeout_ms) {
    long long deadline = now_ms() + timeout_ms;
    while (c->status_count < want) {
        long long rem = deadline - now_ms();
        if (rem <= 0) return 0;
        pump_ms(c, rem < 50 ? (int)rem : 50);
    }
    return 1;
}

static int wait_for_finished(struct ctx *c, int timeout_ms) {
    long long deadline = now_ms() + timeout_ms;
    while (c->finished_count == 0) {
        long long rem = deadline - now_ms();
        if (rem <= 0) return 0;
        pump_ms(c, rem < 50 ? (int)rem : 50);
    }
    // Keep draining briefly to catch duplicate Finished replies.
    long long quiet = now_ms() + 400;
    while (now_ms() < quiet) {
        pump_ms(c, 50);
    }
    return c->finished_count > 0;
}

static void drain_ms(struct ctx *c, int ms) {
    long long deadline = now_ms() + ms;
    while (now_ms() < deadline) {
        pump_ms(c, 50);
    }
}

static int wait_map(struct ctx *c, int timeout_ms) {
    long long deadline = now_ms() + timeout_ms;
    while (!c->mapped) {
        long long rem = deadline - now_ms();
        if (rem <= 0) return 0;
        pump_ms(c, rem < 50 ? (int)rem : 50);
    }
    return 1;
}

static int window_aware_version(Display *dpy, Window w, Atom aware, long *out_version) {
    Atom actual = None;
    int fmt = 0;
    unsigned long n = 0, after = 0;
    unsigned char *data = NULL;
    int rc = XGetWindowProperty(dpy, w, aware, 0, 1, False, XA_ATOM, &actual, &fmt, &n, &after, &data);
    int ok = 0;
    if (rc == Success && data != NULL) {
        if (fmt == 32 && n >= 1) {
            long v = *(long *)data;
            if (out_version) *out_version = v;
            ok = 1;
        }
        XFree(data);
    }
    return ok;
}

static Window find_target(Display *dpy, Window root, Atom aware, Window source, long *out_version) {
    Window rr = None, child = None;
    int rx = 0, ry = 0, wx = 0, wy = 0;
    unsigned int mask = 0;
    if (XQueryPointer(dpy, root, &rr, &child, &rx, &ry, &wx, &wy, &mask)) {
        if (child != None && child != source) {
            Window w = child;
            for (int depth = 0; depth < 16 && w != None && w != root; depth++) {
                long ver = 0;
                if (window_aware_version(dpy, w, aware, &ver)) {
                    if (out_version) *out_version = ver;
                    return w;
                }
                Window root_ret = None, parent_ret = None;
                Window *kids = NULL;
                unsigned int nkids = 0;
                if (!XQueryTree(dpy, w, &root_ret, &parent_ret, &kids, &nkids)) break;
                if (kids) XFree(kids);
                w = parent_ret;
            }
        }
    }
    long ver = 0;
    if (window_aware_version(dpy, root, aware, &ver)) {
        if (out_version) *out_version = ver;
        return root;
    }
    return None;
}

static int primary_owner_mode(const char *text) {
    struct ctx c;
    memset(&c, 0, sizeof(c));
    c.dpy = XOpenDisplay(NULL);
    if (!c.dpy) {
        fprintf(stderr, "xdnd-source: XOpenDisplay failed\n");
        return 2;
    }
    c.root = DefaultRootWindow(c.dpy);
    Atom primary = XInternAtom(c.dpy, "PRIMARY", False);
    c.win = XCreateSimpleWindow(c.dpy, c.root, 0, 0, 1, 1, 0, 0, 0);
    XSetSelectionOwner(c.dpy, primary, c.win, CurrentTime);
    XFlush(c.dpy);
    if (XGetSelectionOwner(c.dpy, primary) != c.win) {
        fprintf(stderr, "xdnd-source: failed to own PRIMARY\n");
        return 4;
    }
    c.a.selection = primary;
    c.a.targets = XInternAtom(c.dpy, "TARGETS", False);
    c.a.utf8 = XInternAtom(c.dpy, "UTF8_STRING", False);
    c.a.plain_utf8 = XInternAtom(c.dpy, "text/plain;charset=utf-8", False);
    c.a.plain = XInternAtom(c.dpy, "text/plain", False);
    c.a.string = XInternAtom(c.dpy, "STRING", False);
    c.payload = text;
    c.payload_len = strlen(text);
    c.offered[c.n_offered++] = c.a.utf8;
    c.offered[c.n_offered++] = c.a.plain_utf8;
    c.offered[c.n_offered++] = c.a.plain;
    c.offered[c.n_offered++] = c.a.string;
    printf("primary-owner-ready\n");
    for (;;) {
        pump_ms(&c, 100);
    }
    return 0;
}

static int primary_read_mode(void) {
    Display *dpy = XOpenDisplay(NULL);
    if (!dpy) {
        fprintf(stderr, "xdnd-source: XOpenDisplay failed\n");
        return 2;
    }
    Window root = DefaultRootWindow(dpy);
    Atom primary = XInternAtom(dpy, "PRIMARY", False);
    Atom utf8 = XInternAtom(dpy, "UTF8_STRING", False);
    Atom prop = XInternAtom(dpy, "VEIN_PRIMARY_READ", False);
    Window win = XCreateSimpleWindow(dpy, root, 0, 0, 1, 1, 0, 0, 0);
    XConvertSelection(dpy, primary, utf8, prop, win, CurrentTime);
    XFlush(dpy);
    long long deadline = now_ms() + 3000;
    int fd = ConnectionNumber(dpy);
    while (now_ms() < deadline) {
        while (XPending(dpy) > 0) {
            XEvent ev;
            XNextEvent(dpy, &ev);
            if (ev.type == SelectionNotify && ev.xselection.requestor == win) {
                if (ev.xselection.property == None) {
                    printf("primary-read \n");
                    XCloseDisplay(dpy);
                    return 0;
                }
                Atom actual = None;
                int fmt = 0;
                unsigned long n = 0, after = 0;
                unsigned char *data = NULL;
                int rc = XGetWindowProperty(dpy, win, prop, 0, 65536, True, AnyPropertyType,
                                            &actual, &fmt, &n, &after, &data);
                if (rc != Success) n = 0;
                printf("primary-read ");
                if (data && n > 0) fwrite(data, 1, (size_t)n, stdout);
                printf("\n");
                if (data) XFree(data);
                XCloseDisplay(dpy);
                return 0;
            }
        }
        struct pollfd pfd = {.fd = fd, .events = POLLIN};
        poll(&pfd, 1, 50);
    }
    printf("primary-read-timeout\n");
    XCloseDisplay(dpy);
    return 1;
}

static void usage(void) {
    fprintf(stderr,
            "usage: xdnd-source --offer text|uri --payload STRING --x N --y N "
            "[--mode drop|reject|cancel|disconnect] [--hold-file PATH] [--start-file PATH]\n"
            "       xdnd-source --primary-owner TEXT | --primary-read\n");
}

int main(int argc, char **argv) {
    setvbuf(stdout, NULL, _IONBF, 0);
    struct ctx c;
    memset(&c, 0, sizeof(c));
    c.target = None;
    int px = 300, py = 250;
    const char *offer_kind = "text";
    c.payload = "xdnd synthetic text";
    c.mode = "drop";
    const char *primary_owner_text = NULL;
    int primary_read = 0;
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--offer") == 0 && i + 1 < argc) offer_kind = argv[++i];
        else if (strcmp(argv[i], "--payload") == 0 && i + 1 < argc) c.payload = argv[++i];
        else if (strcmp(argv[i], "--x") == 0 && i + 1 < argc) px = atoi(argv[++i]);
        else if (strcmp(argv[i], "--y") == 0 && i + 1 < argc) py = atoi(argv[++i]);
        else if (strcmp(argv[i], "--mode") == 0 && i + 1 < argc) c.mode = argv[++i];
        else if (strcmp(argv[i], "--hold-file") == 0 && i + 1 < argc) c.hold_file = argv[++i];
        else if (strcmp(argv[i], "--start-file") == 0 && i + 1 < argc) c.start_file = argv[++i];
        else if (strcmp(argv[i], "--primary-owner") == 0 && i + 1 < argc) primary_owner_text = argv[++i];
        else if (strcmp(argv[i], "--primary-read") == 0) primary_read = 1;
        else { usage(); return 2; }
    }
    if (primary_owner_text) {
        return primary_owner_mode(primary_owner_text);
    }
    if (primary_read) {
        return primary_read_mode();
    }
    c.payload_len = strlen(c.payload);
    printf("payload-len %zu\n", c.payload_len);
    printf("payload-hex ");
    print_hex((const unsigned char *)c.payload, c.payload_len);
    printf("\n");

    c.dpy = XOpenDisplay(NULL);
    if (!c.dpy) {
        fprintf(stderr, "xdnd-source: XOpenDisplay failed\n");
        return 2;
    }
    c.root = DefaultRootWindow(c.dpy);
    c.a.aware = XInternAtom(c.dpy, "XdndAware", False);
    c.a.enter = XInternAtom(c.dpy, "XdndEnter", False);
    c.a.position = XInternAtom(c.dpy, "XdndPosition", False);
    c.a.status = XInternAtom(c.dpy, "XdndStatus", False);
    c.a.drop = XInternAtom(c.dpy, "XdndDrop", False);
    c.a.finished = XInternAtom(c.dpy, "XdndFinished", False);
    c.a.leave = XInternAtom(c.dpy, "XdndLeave", False);
    c.a.selection = XInternAtom(c.dpy, "XdndSelection", False);
    c.a.type_list = XInternAtom(c.dpy, "XdndTypeList", False);
    c.a.action_copy = XInternAtom(c.dpy, "XdndActionCopy", False);
    c.a.action_move = XInternAtom(c.dpy, "XdndActionMove", False);
    c.a.utf8 = XInternAtom(c.dpy, "UTF8_STRING", False);
    c.a.plain_utf8 = XInternAtom(c.dpy, "text/plain;charset=utf-8", False);
    c.a.plain = XInternAtom(c.dpy, "text/plain", False);
    c.a.string = XInternAtom(c.dpy, "STRING", False);
    c.a.uri_list = XInternAtom(c.dpy, "text/uri-list", False);
    c.a.targets = XInternAtom(c.dpy, "TARGETS", False);

    c.win = XCreateSimpleWindow(c.dpy, c.root, 20, 20, 200, 120, 1,
                                BlackPixel(c.dpy, DefaultScreen(c.dpy)),
                                WhitePixel(c.dpy, DefaultScreen(c.dpy)));
    XStoreName(c.dpy, c.win, "XDND Source");
    XSelectInput(c.dpy, c.win, StructureNotifyMask | PropertyChangeMask);
    XMapWindow(c.dpy, c.win);
    XFlush(c.dpy);
    if (!wait_map(&c, 5000)) {
        fprintf(stderr, "xdnd-source: window never mapped\n");
        return 4;
    }
    printf("mapped win=0x%lx\n", (unsigned long)c.win);

    XSetSelectionOwner(c.dpy, c.a.selection, c.win, CurrentTime);
    XFlush(c.dpy);
    Window owner = XGetSelectionOwner(c.dpy, c.a.selection);
    if (owner != c.win) {
        fprintf(stderr, "xdnd-source: failed to own XdndSelection (owner=0x%lx)\n", (unsigned long)owner);
        return 4;
    }
    printf("owns-selection\n");

    if (strcmp(offer_kind, "uri") == 0) {
        c.offered[c.n_offered++] = c.a.uri_list;
        c.has_list = 0;
    } else {
        c.offered[c.n_offered++] = c.a.utf8;
        c.offered[c.n_offered++] = c.a.plain_utf8;
        c.offered[c.n_offered++] = c.a.plain;
        c.offered[c.n_offered++] = c.a.string;
        c.has_list = 1;
        XChangeProperty(c.dpy, c.win, c.a.type_list, XA_ATOM, 32, PropModeReplace,
                        (unsigned char *)c.offered, c.n_offered);
        XFlush(c.dpy);
    }

    long target_version = 0;
    c.target = find_target(c.dpy, c.root, c.a.aware, c.win, &target_version);
    if (c.target == None) {
        printf("no-xdnd-aware-target\n");
        XCloseDisplay(c.dpy);
        return 3;
    }
    printf("target 0x%lx version=%ld\n", (unsigned long)c.target, target_version);

    if (c.start_file) {
        long long deadline = now_ms() + 10000;
        while (!file_exists(c.start_file)) {
            if (now_ms() >= deadline) {
                printf("timeout-start\n");
                XCloseDisplay(c.dpy);
                return 8;
            }
            pump_ms(&c, 20);
        }
        printf("start-released\n");
    }

    send_enter(&c);
    printf("position-sent 1\n");
    send_position(&c, px, py);
    if (!wait_for_status(&c, 1, 5000)) {
        printf("timeout-status 1\n");
        XCloseDisplay(c.dpy);
        return 6;
    }
    if (c.hold_file) {
        long long deadline = now_ms() + 10000;
        while (!file_exists(c.hold_file)) {
            if (now_ms() >= deadline) {
                printf("timeout-hold\n");
                XCloseDisplay(c.dpy);
                return 8;
            }
            pump_ms(&c, 20);
        }
        printf("hold-released\n");
        if (strcmp(c.mode, "cancel") == 0) {
            send_leave(&c);
            drain_ms(&c, 400);
            printf("finished count=%d\n", c.finished_count);
            XCloseDisplay(c.dpy);
            return 0;
        }
        if (strcmp(c.mode, "disconnect") == 0) {
            printf("disconnecting\n");
            XCloseDisplay(c.dpy);
            return 0;
        }
    }
    if (strcmp(c.mode, "cancel") == 0) {
        send_leave(&c);
        drain_ms(&c, 400);
        printf("finished count=%d\n", c.finished_count);
        XCloseDisplay(c.dpy);
        return 0;
    }
    if (strcmp(c.mode, "disconnect") == 0) {
        printf("disconnecting\n");
        XCloseDisplay(c.dpy);
        return 0;
    }

    printf("position-sent 2\n");
    send_position(&c, px + 1, py + 1);
    if (!wait_for_status(&c, 2, 5000)) {
        printf("timeout-status 2\n");
        XCloseDisplay(c.dpy);
        return 6;
    }
    // Give the Wayland target a bounded moment to answer accept/set_actions
    // after the bridge advertised the offer; real drags pause while moving.
    usleep(120000);
    send_drop(&c);
    int got_finished = wait_for_finished(&c, 5000);
    printf("finished accepted=%d action=%s count=%d\n",
           c.finished_accepted,
           c.finished_action_copy ? "copy" : "none",
           c.finished_count);
    XCloseDisplay(c.dpy);
    if (!got_finished) return 7;
    return 0;
}
