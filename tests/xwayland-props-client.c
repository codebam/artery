// SPDX-License-Identifier: MIT
//
// An X11 client that retitles itself after it has been announced.
//
// What the test needs that the float client could not give it is a window
// whose name changes on cue, the way a browser's changes while a page loads:
// `WM_NAME` through XStoreName, and `_NET_WM_NAME` — the UTF-8 property a
// modern toolkit writes — together, so neither path to the same fact can be
// the one that works by luck.
//
// Prints `mapped` once the window is up (the moment after which the test can
// wait for the announcement of the first title), then waits for the test to
// write a line on stdin — its cue that the `view.props` subscriber is
// attached — prints `retitled` after both writes and stays alive serving
// events until it is killed, like tests/xwayland-float-client.c. Exit 2 if
// there is no display to map into, 1 if the map never completes.
#include <X11/Xatom.h>
#include <X11/Xlib.h>
#include <X11/Xutil.h>
#include <errno.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

static long long now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000LL + ts.tv_nsec / 1000000LL;
}

int main(void) {
    const int w = 320, h = 140;

    Display *d = XOpenDisplay(NULL);
    if (!d) {
        fprintf(stderr, "no X display — is Xwayland running?\n");
        return 2;
    }
    int screen = DefaultScreen(d);
    Window root = RootWindow(d, screen);
    Window win = XCreateSimpleWindow(d, root, 0, 0, w, h, 0, BlackPixel(d, screen),
                                     WhitePixel(d, screen));

    XStoreName(d, win, "Before Retitle");
    XClassHint class_hint = {.res_name = "viewport-props-test", .res_class = "ViewportProps"};
    XSetClassHint(d, win, &class_hint);
    XSelectInput(d, win, StructureNotifyMask | ExposureMask);

    XMapWindow(d, win);
    XFlush(d);

    // Mapping is asynchronous; the announcement cannot be waited on before
    // the window is up and named. Bound the wait so a dropped map fails
    // instead of hanging the test.
    int mapped = 0;
    const long long deadline = now_ms() + 10000;
    while (!mapped) {
        while (XPending(d) > 0) {
            XEvent event;
            XNextEvent(d, &event);
            if (event.type == MapNotify && event.xmap.window == win) {
                mapped = 1;
                break;
            }
        }
        if (mapped) {
            break;
        }
        const long long remain = deadline - now_ms();
        if (remain <= 0) {
            break;
        }
        struct pollfd pfd = {.fd = ConnectionNumber(d), .events = POLLIN};
        int ready = poll(&pfd, 1, remain > 10000 ? 10000 : (int)remain);
        if (ready < 0) {
            if (errno == EINTR) {
                continue;
            }
            fprintf(stderr, "poll on the X connection failed: %s\n", strerror(errno));
            XCloseDisplay(d);
            return 1;
        }
        if (ready == 0) {
            break;
        }
    }
    if (!mapped) {
        fprintf(stderr, "timed out waiting for MapNotify on 0x%lx\n", (unsigned long)win);
        XCloseDisplay(d);
        return 1;
    }
    printf("mapped\n");
    fflush(stdout);

    // The test's cue, not a fixed sleep. It subscribes to `view.props` and
    // only then writes "retitle" to this client's stdin, so the change
    // cannot go out before anything is listening for it: the one-second
    // sleep this replaces raced that subscribe on any machine slow enough
    // to spend a second reading view.query, and the event was then lost
    // rather than late. EOF means the test has gone, which is nobody left
    // to tell.
    char cue[64];
    if (fgets(cue, sizeof cue, stdin) == NULL) {
        XCloseDisplay(d);
        return 0;
    }

    // Both spellings of the same fact. `WM_NAME` is what XStoreName writes;
    // `_NET_WM_NAME` is what a GTK or Qt client writes alongside it, and a
    // compositor that reads only one of the two passes half of this test.
    XStoreName(d, win, "After Retitle");
    Atom net_wm_name = XInternAtom(d, "_NET_WM_NAME", False);
    Atom utf8_string = XInternAtom(d, "UTF8_STRING", False);
    XChangeProperty(d, win, net_wm_name, utf8_string, 8, PropModeReplace,
                    (unsigned char *)"After Retitle", 13);
    XFlush(d);
    printf("retitled\n");
    fflush(stdout);

    // Stay alive serving events until the test kills us: a window that
    // exits takes its properties with it, and the test still has events
    // arriving to drain.
    for (;;) {
        XEvent event;
        XNextEvent(d, &event);
    }
    return 0;
}
