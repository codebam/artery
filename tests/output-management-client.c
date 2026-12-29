/* SPDX-License-Identifier: MIT
 *
 * Drive wlr-output-management-v1 the way wlr-randr and kanshi do.
 *
 * This client exercises the full monitor-change conversation over the real
 * Wayland socket:
 *
 *   - wait for every advertised head/mode/property and done(serial);
 *   - `test` a changed configuration: it must succeed and mutate nothing
 *     (no head events, no serial bump, no done);
 *   - `apply` a valid position change: it must report succeeded only after
 *     the backend resolved and committed it, then publish head updates and
 *     a new done(serial);
 *   - apply with a stale serial: exactly one cancelled, no mutation;
 *   - apply an unadvertised custom mode: exactly one failed, no mutation;
 *   - apply a two-head configuration where head #2 cannot be resolved:
 *     exactly one failed and head #1 keeps its prior layout (no partial
 *     state);
 *   - apply a change and disconnect immediately (disappearing client), then
 *     run a fresh smoke client to prove the compositor stayed healthy.
 *
 * Exits 0 on success, 2 if the compositor does not offer the global, 1 on
 * any protocol failure.
 */
#define _GNU_SOURCE

#include <errno.h>
#include <poll.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include <wayland-client.h>

#include "wlr-output-management-unstable-v1-client-protocol.h"

struct mode_info {
	struct zwlr_output_mode_v1 *mode;
	struct mode_info *next;
	int32_t width;
	int32_t height;
	int32_t refresh;
	bool preferred;
};

struct head_info {
	struct zwlr_output_head_v1 *head;
	char name[64];
	bool name_seen;
	bool enabled;
	struct mode_info *modes;
	struct mode_info *current_mode;
	int32_t x;
	int32_t y;
	double scale;
	uint32_t transform;
	uint32_t adaptive_sync;
	bool finished;
};

struct state {
	struct zwlr_output_manager_v1 *manager;
	struct head_info *heads;
	int head_count;
	int head_cap;
	uint32_t serial;
	bool done;

	bool config_done;
	uint32_t config_result; /* 0 none, 1 succeeded, 2 failed, 3 cancelled */
	int result_count;       /* every result callback seen for current config */
	int done_count;         /* manager done callbacks seen for current step */
};

struct head_snap {
	char name[64];
	bool enabled;
	int32_t x;
	int32_t y;
	int32_t width;
	int32_t height;
	int32_t refresh;
	double scale;
	uint32_t transform;
	uint32_t adaptive_sync;
};

/* Dispatch until `flag` is set, with a deadline so a compositor that never
 * answers fails the test instead of hanging it. Polls with the time left
 * rather than blocking in wl_display_dispatch, whose deadline check would
 * never run on a quiet socket, and dispatches events already queued from
 * the last read first, which a bare dispatch would block past. */
static int dispatch_until(struct wl_display *display, bool *flag, int timeout_ms)
{
	struct timespec start;
	clock_gettime(CLOCK_MONOTONIC, &start);

	if (wl_display_dispatch_pending(display) < 0) {
		return -1;
	}
	if (wl_display_flush(display) < 0 && errno != EAGAIN) {
		return -1;
	}

	while (!*flag) {
		struct timespec now;
		clock_gettime(CLOCK_MONOTONIC, &now);
		long elapsed_ms = (now.tv_sec - start.tv_sec) * 1000
			+ (now.tv_nsec - start.tv_nsec) / 1000000;
		long remain = timeout_ms - elapsed_ms;
		if (remain <= 0) {
			return -1;
		}

		if (wl_display_prepare_read(display) != 0) {
			if (wl_display_dispatch_pending(display) < 0) {
				return -1;
			}
			continue;
		}
		struct pollfd pfd = {
			.fd = wl_display_get_fd(display),
			.events = POLLIN,
		};
		int ready = poll(&pfd, 1, (int)remain);
		if (ready < 0) {
			wl_display_cancel_read(display);
			if (errno == EINTR) {
				continue;
			}
			return -1;
		}
		if (ready == 0) {
			wl_display_cancel_read(display);
			return -1;
		}
		if (wl_display_read_events(display) < 0) {
			return -1;
		}
		if (wl_display_dispatch_pending(display) < 0) {
			return -1;
		}
	}
	return 0;
}

/* Pump the socket for `ms` milliseconds, ignoring timeout, to catch duplicate
 * result callbacks or unexpected head/done events after an answer. */
static int drain_for(struct wl_display *display, int ms)
{
	struct timespec start;
	clock_gettime(CLOCK_MONOTONIC, &start);

	if (wl_display_dispatch_pending(display) < 0) {
		return -1;
	}
	if (wl_display_flush(display) < 0 && errno != EAGAIN) {
		return -1;
	}
	for (;;) {
		struct timespec now;
		clock_gettime(CLOCK_MONOTONIC, &now);
		long elapsed_ms = (now.tv_sec - start.tv_sec) * 1000
			+ (now.tv_nsec - start.tv_nsec) / 1000000;
		long remain = ms - elapsed_ms;
		if (remain <= 0) {
			return 0;
		}
		if (wl_display_prepare_read(display) != 0) {
			if (wl_display_dispatch_pending(display) < 0) {
				return -1;
			}
			continue;
		}
		struct pollfd pfd = {
			.fd = wl_display_get_fd(display),
			.events = POLLIN,
		};
		int ready = poll(&pfd, 1, (int)remain);
		if (ready < 0) {
			wl_display_cancel_read(display);
			if (errno == EINTR) {
				continue;
			}
			return -1;
		}
		if (ready == 0) {
			wl_display_cancel_read(display);
			return 0;
		}
		if (wl_display_read_events(display) < 0) {
			return -1;
		}
		if (wl_display_dispatch_pending(display) < 0) {
			return -1;
		}
	}
}

static void handle_mode_size(void *data, struct zwlr_output_mode_v1 *mode,
	int32_t width, int32_t height)
{
	struct mode_info *mi = data;
	(void)mode;
	mi->width = width;
	mi->height = height;
}

static void handle_mode_refresh(void *data, struct zwlr_output_mode_v1 *mode,
	int32_t refresh)
{
	struct mode_info *mi = data;
	(void)mode;
	mi->refresh = refresh;
}

static void handle_mode_preferred(void *data, struct zwlr_output_mode_v1 *mode)
{
	struct mode_info *mi = data;
	(void)mode;
	mi->preferred = true;
}

static void handle_mode_finished(void *data, struct zwlr_output_mode_v1 *mode)
{
	struct mode_info *mi = data;
	(void)mode;
	(void)mi;
}

static const struct zwlr_output_mode_v1_listener mode_listener = {
	.size = handle_mode_size,
	.refresh = handle_mode_refresh,
	.preferred = handle_mode_preferred,
	.finished = handle_mode_finished,
};

static struct head_info *find_head_by_obj(struct state *state,
	struct zwlr_output_head_v1 *head)
{
	for (int i = 0; i < state->head_count; i++) {
		if (state->heads[i].head == head) {
			return &state->heads[i];
		}
	}
	return NULL;
}

static void handle_head_name(void *data, struct zwlr_output_head_v1 *head,
	const char *name)
{
	struct state *state = data;
	struct head_info *hi = find_head_by_obj(state, head);
	if (hi == NULL) {
		return;
	}
	snprintf(hi->name, sizeof(hi->name), "%s", name);
	hi->name_seen = true;
}

static void handle_head_description(void *data,
	struct zwlr_output_head_v1 *head, const char *description)
{
	(void)data;
	(void)head;
	(void)description;
}

static void handle_head_physical_size(void *data,
	struct zwlr_output_head_v1 *head, int32_t width, int32_t height)
{
	(void)data;
	(void)head;
	(void)width;
	(void)height;
}

static void handle_head_mode(void *data, struct zwlr_output_head_v1 *head,
	struct zwlr_output_mode_v1 *mode)
{
	struct state *state = data;
	struct head_info *hi = find_head_by_obj(state, head);
	struct mode_info *mi = calloc(1, sizeof(*mi));
	if (hi == NULL || mi == NULL) {
		return;
	}
	mi->mode = mode;
	mi->next = hi->modes;
	hi->modes = mi;
	zwlr_output_mode_v1_add_listener(mode, &mode_listener, mi);
}

static void handle_head_enabled(void *data, struct zwlr_output_head_v1 *head,
	int32_t enabled)
{
	struct state *state = data;
	struct head_info *hi = find_head_by_obj(state, head);
	if (hi != NULL) {
		hi->enabled = enabled != 0;
	}
}

static void handle_head_current_mode(void *data,
	struct zwlr_output_head_v1 *head, struct zwlr_output_mode_v1 *mode)
{
	struct state *state = data;
	struct head_info *hi = find_head_by_obj(state, head);
	if (hi == NULL) {
		return;
	}
	hi->current_mode = NULL;
	for (struct mode_info *mi = hi->modes; mi != NULL; mi = mi->next) {
		if (mi->mode == mode) {
			hi->current_mode = mi;
			break;
		}
	}
}

static void handle_head_position(void *data, struct zwlr_output_head_v1 *head,
	int32_t x, int32_t y)
{
	struct state *state = data;
	struct head_info *hi = find_head_by_obj(state, head);
	if (hi != NULL) {
		hi->x = x;
		hi->y = y;
	}
}

static void handle_head_transform(void *data,
	struct zwlr_output_head_v1 *head, int32_t transform)
{
	struct state *state = data;
	struct head_info *hi = find_head_by_obj(state, head);
	if (hi != NULL) {
		hi->transform = (uint32_t)transform;
	}
}

static void handle_head_scale(void *data, struct zwlr_output_head_v1 *head,
	wl_fixed_t scale)
{
	struct state *state = data;
	struct head_info *hi = find_head_by_obj(state, head);
	if (hi != NULL) {
		hi->scale = wl_fixed_to_double(scale);
	}
}

static void handle_head_adaptive_sync(void *data,
	struct zwlr_output_head_v1 *head, uint32_t state_val)
{
	struct state *state = data;
	struct head_info *hi = find_head_by_obj(state, head);
	if (hi != NULL) {
		hi->adaptive_sync = state_val;
	}
}

static void handle_head_finished(void *data,
	struct zwlr_output_head_v1 *head)
{
	struct state *state = data;
	struct head_info *hi = find_head_by_obj(state, head);
	if (hi != NULL) {
		hi->finished = true;
	}
}

static void handle_head_make(void *data, struct zwlr_output_head_v1 *head,
	const char *make)
{
	(void)data;
	(void)head;
	(void)make;
}

static void handle_head_model(void *data, struct zwlr_output_head_v1 *head,
	const char *model)
{
	(void)data;
	(void)head;
	(void)model;
}

static void handle_head_serial_number(void *data,
	struct zwlr_output_head_v1 *head, const char *serial_number)
{
	(void)data;
	(void)head;
	(void)serial_number;
}

static const struct zwlr_output_head_v1_listener head_listener = {
	.name = handle_head_name,
	.description = handle_head_description,
	.physical_size = handle_head_physical_size,
	.mode = handle_head_mode,
	.enabled = handle_head_enabled,
	.current_mode = handle_head_current_mode,
	.position = handle_head_position,
	.transform = handle_head_transform,
	.scale = handle_head_scale,
	.finished = handle_head_finished,
	.make = handle_head_make,
	.model = handle_head_model,
	.serial_number = handle_head_serial_number,
	.adaptive_sync = handle_head_adaptive_sync,
};

static void handle_config_succeeded(void *data,
	struct zwlr_output_configuration_v1 *configuration)
{
	struct state *state = data;
	(void)configuration;
	state->config_result = 1;
	state->config_done = true;
	state->result_count++;
}

static void handle_config_failed(void *data,
	struct zwlr_output_configuration_v1 *configuration)
{
	struct state *state = data;
	(void)configuration;
	state->config_result = 2;
	state->config_done = true;
	state->result_count++;
}

static void handle_config_cancelled(void *data,
	struct zwlr_output_configuration_v1 *configuration)
{
	struct state *state = data;
	(void)configuration;
	state->config_result = 3;
	state->config_done = true;
	state->result_count++;
}

static const struct zwlr_output_configuration_v1_listener config_listener = {
	.succeeded = handle_config_succeeded,
	.failed = handle_config_failed,
	.cancelled = handle_config_cancelled,
};

static void handle_manager_head(void *data,
	struct zwlr_output_manager_v1 *manager,
	struct zwlr_output_head_v1 *head)
{
	struct state *state = data;
	(void)manager;
	if (state->head_count == state->head_cap) {
		int new_cap = state->head_cap == 0 ? 4 : state->head_cap * 2;
		struct head_info *grown = realloc(state->heads,
			(size_t)new_cap * sizeof(*grown));
		if (grown == NULL) {
			return;
		}
		state->heads = grown;
		state->head_cap = new_cap;
	}
	struct head_info *hi = &state->heads[state->head_count++];
	memset(hi, 0, sizeof(*hi));
	hi->head = head;
	hi->scale = 1.0;
	zwlr_output_head_v1_add_listener(head, &head_listener, state);
}

static void handle_manager_done(void *data,
	struct zwlr_output_manager_v1 *manager, uint32_t serial)
{
	struct state *state = data;
	(void)manager;
	state->serial = serial;
	state->done = true;
	state->done_count++;
}

static void handle_manager_finished(void *data,
	struct zwlr_output_manager_v1 *manager)
{
	(void)data;
	(void)manager;
}

static const struct zwlr_output_manager_v1_listener manager_listener = {
	.head = handle_manager_head,
	.done = handle_manager_done,
	.finished = handle_manager_finished,
};

static void handle_global(void *data, struct wl_registry *registry,
	uint32_t name, const char *interface, uint32_t version)
{
	struct state *state = data;
	(void)version;
	if (strcmp(interface, zwlr_output_manager_v1_interface.name) == 0 &&
		state->manager == NULL) {
		state->manager = wl_registry_bind(registry, name,
			&zwlr_output_manager_v1_interface, 4);
		zwlr_output_manager_v1_add_listener(state->manager,
			&manager_listener, state);
	}
}

static void handle_global_remove(void *data, struct wl_registry *registry,
	uint32_t name)
{
	(void)data;
	(void)registry;
	(void)name;
}

static const struct wl_registry_listener registry_listener = {
	.global = handle_global,
	.global_remove = handle_global_remove,
};

static int find_head_index(struct state *state, const char *name)
{
	for (int i = 0; i < state->head_count; i++) {
		if (state->heads[i].name_seen &&
			strcmp(state->heads[i].name, name) == 0) {
			return i;
		}
	}
	return -1;
}

static struct head_snap snap_head(struct state *state, int idx)
{
	struct head_snap s;
	memset(&s, 0, sizeof(s));
	if (idx < 0 || idx >= state->head_count) {
		return s;
	}
	struct head_info *hi = &state->heads[idx];
	snprintf(s.name, sizeof(s.name), "%s", hi->name);
	s.enabled = hi->enabled;
	s.x = hi->x;
	s.y = hi->y;
	s.scale = hi->scale;
	s.transform = hi->transform;
	s.adaptive_sync = hi->adaptive_sync;
	if (hi->current_mode != NULL) {
		s.width = hi->current_mode->width;
		s.height = hi->current_mode->height;
		s.refresh = hi->current_mode->refresh;
	}
	return s;
}

static bool snap_equal(struct head_snap a, struct head_snap b)
{
	return strcmp(a.name, b.name) == 0
		&& a.enabled == b.enabled
		&& a.x == b.x && a.y == b.y
		&& a.width == b.width && a.height == b.height
		&& a.refresh == b.refresh
		&& a.scale > b.scale - 0.001 && a.scale < b.scale + 0.001
		&& a.transform == b.transform
		&& a.adaptive_sync == b.adaptive_sync;
}

static void print_snap(const char *label, int idx, struct head_snap s)
{
	printf("     %s[%d] %s enabled=%d pos=%d,%d mode=%dx%d@%d scale=%.2f transform=%u adaptive=%u\n",
		label, idx, s.name, s.enabled ? 1 : 0, s.x, s.y,
		s.width, s.height, s.refresh, s.scale, s.transform,
		s.adaptive_sync);
}

struct cfg_build {
	struct zwlr_output_configuration_v1 *cfg;
	struct zwlr_output_configuration_head_v1 **heads;
	int count;
};

static int build_config_serial(struct state *state, uint32_t serial,
	struct cfg_build *b)
{
	memset(b, 0, sizeof(*b));
	b->cfg = zwlr_output_manager_v1_create_configuration(state->manager,
		serial);
	if (b->cfg == NULL) {
		fprintf(stderr, "create_configuration failed\n");
		return -1;
	}
	zwlr_output_configuration_v1_add_listener(b->cfg, &config_listener,
		state);
	b->count = state->head_count;
	b->heads = calloc((size_t)b->count, sizeof(*b->heads));
	if (b->heads == NULL) {
		return -1;
	}
	for (int i = 0; i < b->count; i++) {
		b->heads[i] = zwlr_output_configuration_v1_enable_head(b->cfg,
			state->heads[i].head);
		if (b->heads[i] == NULL) {
			fprintf(stderr, "enable_head did not create a config head\n");
			return -1;
		}
	}
	return 0;
}

static int build_config(struct state *state, struct cfg_build *b)
{
	return build_config_serial(state, state->serial, b);
}

static int build_config_disable(struct state *state, int disabled_idx,
	struct cfg_build *b)
{
	memset(b, 0, sizeof(*b));
	b->cfg = zwlr_output_manager_v1_create_configuration(state->manager,
		state->serial);
	if (b->cfg == NULL) {
		return -1;
	}
	zwlr_output_configuration_v1_add_listener(b->cfg, &config_listener,
		state);
	b->count = state->head_count;
	b->heads = calloc((size_t)b->count, sizeof(*b->heads));
	if (b->heads == NULL) {
		return -1;
	}
	for (int i = 0; i < b->count; i++) {
		if (i == disabled_idx) {
			zwlr_output_configuration_v1_disable_head(b->cfg,
				state->heads[i].head);
			continue;
		}
		b->heads[i] = zwlr_output_configuration_v1_enable_head(b->cfg,
			state->heads[i].head);
		if (b->heads[i] == NULL) {
			return -1;
		}
	}
	return 0;
}

static void destroy_config(struct cfg_build *b)
{
	if (b->cfg != NULL) {
		zwlr_output_configuration_v1_destroy(b->cfg);
		b->cfg = NULL;
	}
	free(b->heads);
	b->heads = NULL;
}

static void reset_result(struct state *state)
{
	state->config_result = 0;
	state->config_done = false;
	state->result_count = 0;
	state->done = false;
	state->done_count = 0;
}

static int expect_result(struct wl_display *display, struct state *state,
	uint32_t expected, const char *what)
{
	if (dispatch_until(display, &state->config_done, 5000) < 0) {
		if (wl_display_get_error(display) != 0) {
			fprintf(stderr, "%s: disconnected waiting for result\n", what);
		} else {
			fprintf(stderr, "%s: no configuration result\n", what);
		}
		return -1;
	}
	if (drain_for(display, 120) < 0) {
		fprintf(stderr, "%s: protocol error while draining\n", what);
		return -1;
	}
	if (state->result_count != 1) {
		fprintf(stderr, "%s: expected exactly one result, saw %d\n",
			what, state->result_count);
		return -1;
	}
	if (state->config_result != expected) {
		fprintf(stderr, "%s: expected result %u, got %u\n",
			what, expected, state->config_result);
		return -1;
	}
	return 0;
}

static int smoke_only(struct wl_display *display, struct state *state,
	int expect_heads)
{
	if (state->manager == NULL) {
		return 2;
	}
	if (dispatch_until(display, &state->done, 5000) < 0) {
		fprintf(stderr, "smoke: no done(serial)\n");
		return 1;
	}
	if (state->head_count != expect_heads) {
		fprintf(stderr, "smoke: expected %d heads, saw %d\n",
			expect_heads, state->head_count);
		return 1;
	}
	for (int i = 0; i < state->head_count; i++) {
		if (!state->heads[i].name_seen ||
			state->heads[i].current_mode == NULL) {
			fprintf(stderr, "smoke: head %d incomplete\n", i);
			return 1;
		}
	}
	printf("ok   compositor still healthy after a disappearing client\n");
	return 0;
}

static int expect_rejected_no_change(struct wl_display *display,
	struct state *state, int h0, int h1, uint32_t serial,
	struct head_snap before0, struct head_snap before1,
	struct cfg_build *b, const char *what)
{
	if (expect_result(display, state, 2u, what) != 0) {
		destroy_config(b);
		return -1;
	}
	struct head_snap now0 = snap_head(state, h0);
	struct head_snap now1 = snap_head(state, h1);
	if (state->done_count != 0 || state->serial != serial) {
		fprintf(stderr, "%s bumped serial/done%c", what, 10);
		destroy_config(b);
		return -1;
	}
	if (!snap_equal(now0, before0) || !snap_equal(now1, before1)) {
		fprintf(stderr, "%s mutated head state%c", what, 10);
		destroy_config(b);
		return -1;
	}
	destroy_config(b);
	printf("ok   %s failed with no serial or layout change%c", what, 10);
	return 0;
}

static int run_mirror_cases(struct wl_display *display, struct state *state)
{
	int h0 = find_head_index(state, "HEADLESS-1");
	int h1 = find_head_index(state, "HEADLESS-2");
	if (h0 < 0 || h1 < 0) {
		fprintf(stderr, "mirror cases: missing HEADLESS heads%c", 10);
		return 1;
	}
	uint32_t serial0 = state->serial;
	struct head_snap cur0 = snap_head(state, h0);
	struct head_snap cur1 = snap_head(state, h1);
	print_snap("mirror", h0, cur0);
	print_snap("mirror", h1, cur1);
	if (!cur0.enabled || !cur1.enabled) {
		fprintf(stderr, "mirror cases: both heads must be enabled%c", 10);
		return 1;
	}
	struct cfg_build b;

	if (build_config(state, &b) != 0)
		return 1;
	zwlr_output_configuration_head_v1_set_scale(b.heads[h1],
		wl_fixed_from_double(2.0));
	reset_result(state);
	zwlr_output_configuration_v1_test(b.cfg);
	if (expect_rejected_no_change(display, state, h0, h1, serial0,
		cur0, cur1, &b, "sink scale test") != 0)
		return 1;

	if (build_config(state, &b) != 0)
		return 1;
	zwlr_output_configuration_head_v1_set_transform(b.heads[h1],
		WL_OUTPUT_TRANSFORM_90);
	reset_result(state);
	zwlr_output_configuration_v1_test(b.cfg);
	if (expect_rejected_no_change(display, state, h0, h1, serial0,
		cur0, cur1, &b, "sink transform test") != 0)
		return 1;

	if (build_config(state, &b) != 0)
		return 1;
	zwlr_output_configuration_head_v1_set_scale(b.heads[h1],
		wl_fixed_from_double(2.0));
	reset_result(state);
	zwlr_output_configuration_v1_apply(b.cfg);
	if (expect_rejected_no_change(display, state, h0, h1, serial0,
		cur0, cur1, &b, "sink scale apply") != 0)
		return 1;

	if (build_config(state, &b) != 0)
		return 1;
	zwlr_output_configuration_head_v1_set_transform(b.heads[h1],
		WL_OUTPUT_TRANSFORM_90);
	reset_result(state);
	zwlr_output_configuration_v1_apply(b.cfg);
	if (expect_rejected_no_change(display, state, h0, h1, serial0,
		cur0, cur1, &b, "sink transform apply") != 0)
		return 1;

	if (build_config(state, &b) != 0)
		return 1;
	zwlr_output_configuration_head_v1_set_position(b.heads[h0], 333, 44);
	zwlr_output_configuration_head_v1_set_scale(b.heads[h1],
		wl_fixed_from_double(2.0));
	reset_result(state);
	zwlr_output_configuration_v1_apply(b.cfg);
	if (expect_rejected_no_change(display, state, h0, h1, serial0,
		cur0, cur1, &b, "split with source move") != 0)
		return 1;

	if (build_config(state, &b) != 0)
		return 1;
	int32_t new_x = cur1.x + 32;
	int32_t new_y = cur1.y + 24;
	zwlr_output_configuration_head_v1_set_position(b.heads[h1],
		new_x, new_y);
	reset_result(state);
	zwlr_output_configuration_v1_apply(b.cfg);
	if (expect_result(display, state, 1u, "mirror position-only apply") != 0) {
		destroy_config(&b);
		return 1;
	}
	if (state->done_count == 0) {
		if (dispatch_until(display, &state->done, 5000) < 0) {
			fprintf(stderr, "position-only apply: no done(serial)%c", 10);
			destroy_config(&b);
			return 1;
		}
	}
	if (drain_for(display, 50) < 0 || state->result_count != 1) {
		fprintf(stderr, "position-only apply: duplicate result%c", 10);
		destroy_config(&b);
		return 1;
	}
	if (state->serial == serial0) {
		fprintf(stderr, "position-only apply did not advance serial%c", 10);
		destroy_config(&b);
		return 1;
	}
	uint32_t serial1 = state->serial;
	struct head_snap pos0 = snap_head(state, h0);
	struct head_snap pos1 = snap_head(state, h1);
	print_snap("positioned", h0, pos0);
	print_snap("positioned", h1, pos1);
	if (pos1.x != new_x || pos1.y != new_y) {
		fprintf(stderr, "position-only apply did not move sink%c", 10);
		destroy_config(&b);
		return 1;
	}
	if (!snap_equal(pos0, cur0)) {
		fprintf(stderr, "position-only apply changed source%c", 10);
		destroy_config(&b);
		return 1;
	}
	destroy_config(&b);
	printf("ok   position-only apply moved the sink and kept the source unchanged%c", 10);

	if (build_config(state, &b) != 0)
		return 1;
	zwlr_output_configuration_head_v1_set_scale(b.heads[h1],
		wl_fixed_from_double(2.0));
	reset_result(state);
	zwlr_output_configuration_v1_test(b.cfg);
	if (expect_rejected_no_change(display, state, h0, h1, serial1,
		pos0, pos1, &b, "post-position sink scale test") != 0)
		return 1;
	printf("ok   position-only apply preserved the mirror pair%c", 10);
	return 0;
}

static int run_disable_source(struct wl_display *display, struct state *state)
{
	int h0 = find_head_index(state, "HEADLESS-1");
	int h1 = find_head_index(state, "HEADLESS-2");
	if (h0 < 0 || h1 < 0) {
		fprintf(stderr, "disable source: missing HEADLESS heads%c", 10);
		return 1;
	}
	uint32_t serial0 = state->serial;
	struct head_snap before0 = snap_head(state, h0);
	struct head_snap before1 = snap_head(state, h1);
	if (!before0.enabled || !before1.enabled) {
		fprintf(stderr, "disable source: both heads must start enabled%c", 10);
		return 1;
	}
	struct cfg_build b;
	if (build_config_disable(state, h0, &b) != 0)
		return 1;
	reset_result(state);
	zwlr_output_configuration_v1_apply(b.cfg);
	if (expect_result(display, state, 1u, "disable mirror source") != 0) {
		destroy_config(&b);
		return 1;
	}
	if (state->done_count == 0) {
		if (dispatch_until(display, &state->done, 5000) < 0) {
			fprintf(stderr, "disable source: no done(serial)%c", 10);
			destroy_config(&b);
			return 1;
		}
	}
	if (drain_for(display, 50) < 0 || state->result_count != 1) {
		fprintf(stderr, "disable source: duplicate result%c", 10);
		destroy_config(&b);
		return 1;
	}
	if (state->serial == serial0) {
		fprintf(stderr, "disable source did not advance serial%c", 10);
		destroy_config(&b);
		return 1;
	}
	struct head_snap after0 = snap_head(state, h0);
	struct head_snap after1 = snap_head(state, h1);
	print_snap("source-disabled", h0, after0);
	print_snap("source-disabled", h1, after1);
	destroy_config(&b);
	if (after0.enabled) {
		fprintf(stderr, "disable source: HEADLESS-1 still enabled%c", 10);
		return 1;
	}
	if (!after1.enabled) {
		fprintf(stderr, "disable source: promoted HEADLESS-2 is disabled%c", 10);
		return 1;
	}
	if (after1.x != before1.x || after1.y != before1.y
		|| after1.width != before1.width || after1.height != before1.height
		|| after1.transform != before1.transform
		|| !(after1.scale > before1.scale - 0.001
			&& after1.scale < before1.scale + 0.001)) {
		fprintf(stderr, "disable source: promoted sink geometry changed%c", 10);
		return 1;
	}
	printf("ok   disabling the mirror source succeeded and promoted the sink%c", 10);
	return 0;
}

int main(int argc, char **argv)
{
	int expect_heads = 1;
	bool smoke = false;
	bool mirror_cases = false;
	bool disable_source = false;
	for (int i = 1; i < argc; i++) {
		if (strcmp(argv[i], "--smoke") == 0) {
			smoke = true;
		} else if (strcmp(argv[i], "--mirror-cases") == 0) {
			mirror_cases = true;
		} else if (strcmp(argv[i], "--disable-source") == 0) {
			disable_source = true;
		} else if (strcmp(argv[i], "--expect-heads") == 0 && i + 1 < argc) {
			expect_heads = atoi(argv[++i]);
		}
	}

	struct wl_display *display = wl_display_connect(NULL);
	if (display == NULL) {
		fprintf(stderr, "cannot connect to WAYLAND_DISPLAY\n");
		return 2;
	}

	struct state state = { 0 };
	struct wl_registry *registry = wl_display_get_registry(display);
	wl_registry_add_listener(registry, &registry_listener, &state);
	wl_display_roundtrip(display);

	if (state.manager == NULL) {
		fprintf(stderr, "compositor does not offer zwlr_output_manager_v1\n");
		wl_display_disconnect(display);
		return 2;
	}
	if (smoke) {
		int rc = smoke_only(display, &state, expect_heads);
		wl_display_disconnect(display);
		return rc;
	}

	if (dispatch_until(display, &state.done, 5000) < 0) {
		fprintf(stderr, "no done(serial) arrived from the compositor\n");
		wl_display_disconnect(display);
		return 1;
	}
	if (state.serial == 0) {
		fprintf(stderr, "the compositor sent serial 0\n");
		wl_display_disconnect(display);
		return 1;
	}
	if (state.head_count != expect_heads) {
		fprintf(stderr, "expected %d heads, saw %d\n",
			expect_heads, state.head_count);
		wl_display_disconnect(display);
		return 1;
	}
	for (int i = 0; i < state.head_count; i++) {
		if (!state.heads[i].name_seen ||
			state.heads[i].current_mode == NULL) {
			fprintf(stderr, "head %d was missing name or current mode\n", i);
			wl_display_disconnect(display);
			return 1;
		}
	}
	int h0 = find_head_index(&state, "HEADLESS-1");
	int h1 = find_head_index(&state, "HEADLESS-2");
	if (h0 < 0 || h1 < 0) {
		fprintf(stderr, "expected HEADLESS-1 and HEADLESS-2 heads\n");
		wl_display_disconnect(display);
		return 1;
	}
	printf("ok   advertised %d heads and done(serial=%u)\n",
		state.head_count, state.serial);

	if (mirror_cases) {
		int rc = run_mirror_cases(display, &state);
		wl_display_disconnect(display);
		return rc;
	}
	if (disable_source) {
		int rc = run_disable_source(display, &state);
		wl_display_disconnect(display);
		return rc;
	}

	uint32_t initial_serial = state.serial;
	struct head_snap init0 = snap_head(&state, h0);
	struct head_snap init1 = snap_head(&state, h1);
	print_snap("initial", h0, init0);
	print_snap("initial", h1, init1);

	/* 1. test with a changed position must succeed without side effects. */
	struct cfg_build b;
	if (build_config(&state, &b) != 0) {
		wl_display_disconnect(display);
		return 1;
	}
	zwlr_output_configuration_head_v1_set_position(b.heads[h0], 200, 80);
	reset_result(&state);
	zwlr_output_configuration_v1_test(b.cfg);
	if (expect_result(display, &state, 1u, "test") != 0) {
		destroy_config(&b);
		wl_display_disconnect(display);
		return 1;
	}
	if (state.done_count != 0 || state.serial != initial_serial) {
		fprintf(stderr, "test emitted done/serial bump (done_count=%d serial=%u)\n",
			state.done_count, state.serial);
		destroy_config(&b);
		wl_display_disconnect(display);
		return 1;
	}
	struct head_snap after_test0 = snap_head(&state, h0);
	struct head_snap after_test1 = snap_head(&state, h1);
	if (!snap_equal(after_test0, init0) || !snap_equal(after_test1, init1)) {
		fprintf(stderr, "test mutated head state\n");
		destroy_config(&b);
		wl_display_disconnect(display);
		return 1;
	}
	destroy_config(&b);
	printf("ok   test succeeded with no side effects\n");

	/* 2. apply a real position change: succeeded only after commit, with
	 * refreshed head state and a new serial. */
	if (build_config(&state, &b) != 0) {
		wl_display_disconnect(display);
		return 1;
	}
	zwlr_output_configuration_head_v1_set_position(b.heads[h0], 100, 50);
	reset_result(&state);
	zwlr_output_configuration_v1_apply(b.cfg);
	if (expect_result(display, &state, 1u, "apply") != 0) {
		destroy_config(&b);
		wl_display_disconnect(display);
		return 1;
	}
	if (state.done_count == 0) {
		if (dispatch_until(display, &state.done, 5000) < 0) {
			fprintf(stderr, "apply: no done(serial) after success\n");
			destroy_config(&b);
			wl_display_disconnect(display);
			return 1;
		}
	}
	if (drain_for(display, 50) < 0 || state.result_count != 1) {
		fprintf(stderr, "apply: duplicate result after done\n");
		destroy_config(&b);
		wl_display_disconnect(display);
		return 1;
	}
	if (state.serial == initial_serial) {
		fprintf(stderr, "apply succeeded without advancing serial\n");
		destroy_config(&b);
		wl_display_disconnect(display);
		return 1;
	}
	uint32_t applied_serial = state.serial;
	struct head_snap after_apply0 = snap_head(&state, h0);
	struct head_snap after_apply1 = snap_head(&state, h1);
	print_snap("applied", h0, after_apply0);
	print_snap("applied", h1, after_apply1);
	if (after_apply0.x != 100 || after_apply0.y != 50) {
		fprintf(stderr, "apply did not take effect on HEADLESS-1\n");
		destroy_config(&b);
		wl_display_disconnect(display);
		return 1;
	}
	if (!snap_equal(after_apply1, init1)) {
		fprintf(stderr, "apply changed untouched HEADLESS-2\n");
		destroy_config(&b);
		wl_display_disconnect(display);
		return 1;
	}
	destroy_config(&b);
	printf("ok   apply committed position and advanced serial=%u\n",
		applied_serial);

	/* 3. stale serial is cancelled exactly once and changes nothing. */
	struct cfg_build stale;
	if (build_config_serial(&state, initial_serial, &stale) != 0) {
		wl_display_disconnect(display);
		return 1;
	}
	zwlr_output_configuration_head_v1_set_position(stale.heads[h0], 999, 999);
	reset_result(&state);
	zwlr_output_configuration_v1_apply(stale.cfg);
	if (expect_result(display, &state, 3u, "stale apply") != 0) {
		destroy_config(&stale);
		wl_display_disconnect(display);
		return 1;
	}
	if (state.done_count != 0 || state.serial != applied_serial) {
		fprintf(stderr, "stale apply bumped serial/done\n");
		destroy_config(&stale);
		wl_display_disconnect(display);
		return 1;
	}
	struct head_snap after_stale0 = snap_head(&state, h0);
	struct head_snap after_stale1 = snap_head(&state, h1);
	if (!snap_equal(after_stale0, after_apply0) ||
		!snap_equal(after_stale1, init1)) {
		fprintf(stderr, "stale apply mutated head state\n");
		destroy_config(&stale);
		wl_display_disconnect(display);
		return 1;
	}
	destroy_config(&stale);
	printf("ok   stale serial was cancelled without mutating layout\n");

	/* 4. unadvertised custom mode is rejected with failed and no mutation. */
	if (build_config(&state, &b) != 0) {
		wl_display_disconnect(display);
		return 1;
	}
	zwlr_output_configuration_head_v1_set_custom_mode(b.heads[h0],
		1280, 720, 60000);
	reset_result(&state);
	zwlr_output_configuration_v1_apply(b.cfg);
	if (expect_result(display, &state, 2u, "rejected mode") != 0) {
		destroy_config(&b);
		wl_display_disconnect(display);
		return 1;
	}
	if (state.done_count != 0 || state.serial != applied_serial) {
		fprintf(stderr, "rejected mode bumped serial/done\n");
		destroy_config(&b);
		wl_display_disconnect(display);
		return 1;
	}
	struct head_snap after_rej0 = snap_head(&state, h0);
	struct head_snap after_rej1 = snap_head(&state, h1);
	if (!snap_equal(after_rej0, after_apply0) ||
		!snap_equal(after_rej1, init1)) {
		fprintf(stderr, "rejected mode mutated head state\n");
		destroy_config(&b);
		wl_display_disconnect(display);
		return 1;
	}
	destroy_config(&b);
	printf("ok   rejected mode failed without mutating layout\n");

	/* 5. two-head apply with valid head #1 and unresolvable head #2 must
	 * publish no partial state: head #1 keeps its prior position. */
	if (build_config(&state, &b) != 0) {
		wl_display_disconnect(display);
		return 1;
	}
	zwlr_output_configuration_head_v1_set_position(b.heads[h0], 333, 44);
	zwlr_output_configuration_head_v1_set_custom_mode(b.heads[h1],
		1024, 768, 60000);
	reset_result(&state);
	zwlr_output_configuration_v1_apply(b.cfg);
	if (expect_result(display, &state, 2u, "second-head failure") != 0) {
		destroy_config(&b);
		wl_display_disconnect(display);
		return 1;
	}
	if (state.done_count != 0 || state.serial != applied_serial) {
		fprintf(stderr, "second-head failure bumped serial/done\n");
		destroy_config(&b);
		wl_display_disconnect(display);
		return 1;
	}
	struct head_snap after_two0 = snap_head(&state, h0);
	struct head_snap after_two1 = snap_head(&state, h1);
	if (!snap_equal(after_two0, after_apply0) ||
		!snap_equal(after_two1, init1)) {
		fprintf(stderr, "second-head failure left partial state\n");
		destroy_config(&b);
		wl_display_disconnect(display);
		return 1;
	}
	destroy_config(&b);
	printf("ok   second-head failure left the prior layout intact\n");

	/* 6. disappearing client: apply then disconnect without reading the
	 * answer. The compositor must drop the pending request safely; the
	 * test script runs a fresh smoke client afterwards. */
	if (build_config(&state, &b) != 0) {
		wl_display_disconnect(display);
		return 1;
	}
	zwlr_output_configuration_head_v1_set_position(b.heads[h0], 777, 77);
	zwlr_output_configuration_v1_apply(b.cfg);
	wl_display_flush(display);
	wl_display_disconnect(display);
	printf("ok   disappearing client dispatched apply and disconnected\n");
	return 0;
}
