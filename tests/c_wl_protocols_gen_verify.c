/*
 * Standalone verifier for the generated Wayland interface table
 * (pkg/vein/c/vein_wl_protocols.gen.c).
 *
 * Compile with ASan/UBSan:
 *   clang -std=c11 -Wall -Wextra -Werror -Wno-unused-parameter \
 *         -fsanitize=address,undefined -fno-omit-frame-pointer \
 *         -Ipkg/vein/c tests/c_wl_protocols_gen_verify.c \
 *         pkg/vein/c/vein_wl_protocols.gen.c \
 *         $(pkg-config --cflags --libs wayland-server) -o /tmp/c_wl_proto
 */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "vein_abi.h"
#include "vein_wl_protocols.gen.h"

_Static_assert(VEIN_WL_IFACE_COUNT == 175u, "expected 175 generated Wayland interfaces");
_Static_assert(VEIN_MAX_ARGS == 8u, "expected VEIN_MAX_ARGS == 8u");

static int g_failures = 0;

static void fail(uint32_t iface_idx, const char *iface_name, const char *detail) {
    fprintf(stderr, "FAIL iface[%u] '%s': %s\n",
            (unsigned)iface_idx, iface_name ? iface_name : "(null)", detail);
    g_failures++;
}

typedef struct {
    bool ok;
    uint32_t arg_count;
    int npos; /* index of the single 'n' arg, -1 if none, -2 if multiple */
} SigInfo;

static SigInfo parse_signature(const char *sig) {
    SigInfo info = { true, 0u, -1 };
    if (sig == NULL) {
        info.ok = false;
        return info;
    }

    const char *p = sig;
    /* Optional leading message since-version (e.g. "2?o?on" or bare "7"). */
    while (*p >= '0' && *p <= '9') {
        p++;
    }

    while (*p != '\0') {
        if (*p == '?') {
            p++;
            if (*p != 'o' && *p != 's') {
                info.ok = false;
                return info;
            }
        }
        switch (*p) {
            case 'i':
            case 'u':
            case 'f':
            case 's':
            case 'o':
            case 'n':
            case 'a':
            case 'h':
                break;
            default:
                info.ok = false;
                return info;
        }
        if (*p == 'n') {
            if (info.npos == -1) {
                info.npos = (int)info.arg_count;
            } else {
                info.npos = -2;
            }
        }
        info.arg_count++;
        if (info.arg_count > VEIN_MAX_ARGS) {
            info.ok = false;
            return info;
        }
        p++;
    }
    return info;
}

static bool is_registry_bind(const VeinWlIfaceDesc *desc,
                             const struct wl_message *msg) {
    return desc->iface != NULL && desc->iface->name != NULL && msg->name != NULL &&
           strcmp(desc->iface->name, "wl_registry") == 0 &&
           strcmp(msg->name, "bind") == 0;
}

static void check_message_args(uint32_t iface_idx, const char *iface_name,
                               const char *msg_name, const struct wl_message *msg,
                               const char *kind) {
    if (msg->name == NULL || msg->name[0] == '\0') {
        fail(iface_idx, iface_name, "message has NULL/empty name");
    }
    if (msg->signature == NULL) {
        fail(iface_idx, iface_name, "message has NULL signature");
        return;
    }
    SigInfo sig = parse_signature(msg->signature);
    if (!sig.ok) {
        char detail[256];
        snprintf(detail, sizeof(detail), "%s '%s' has invalid signature \"%s\"",
                 kind, msg_name ? msg_name : "(null)", msg->signature);
        fail(iface_idx, iface_name, detail);
    }
    if (sig.arg_count > VEIN_MAX_ARGS) {
        char detail[256];
        snprintf(detail, sizeof(detail), "%s '%s' has %u args > VEIN_MAX_ARGS (%u)",
                 kind, msg_name ? msg_name : "(null)",
                 (unsigned)sig.arg_count, (unsigned)VEIN_MAX_ARGS);
        fail(iface_idx, iface_name, detail);
    }
    if (msg->types == NULL) {
        char detail[256];
        snprintf(detail, sizeof(detail), "%s '%s' has NULL types array",
                 kind, msg_name ? msg_name : "(null)");
        fail(iface_idx, iface_name, detail);
    }
}

int main(void) {
    if (VEIN_WL_IFACE_COUNT != 175u) {
        fail(0u, "(count)", "VEIN_WL_IFACE_COUNT != 175u");
    }

    /* First pass: per-interface structural validation. */
    for (uint32_t i = 0; i < VEIN_WL_IFACE_COUNT; i++) {
        const VeinWlIfaceDesc *desc = &vein_wl_ifaces[i];

        if (desc->iface == NULL) {
            fail(i, "(null)", "iface pointer is NULL");
            continue;
        }
        const char *name = desc->iface->name;
        if (name == NULL || name[0] == '\0') {
            fail(i, name, "iface->name is NULL/empty");
            continue;
        }
        if (desc->iface->version <= 0 ||
            desc->max_version != (uint32_t)desc->iface->version) {
            char detail[256];
            snprintf(detail, sizeof(detail),
                     "max_version %u != iface->version %d",
                     (unsigned)desc->max_version, desc->iface->version);
            fail(i, name, detail);
        }
        if (desc->iface->method_count < 0 ||
            (uint32_t)desc->iface->method_count != desc->req_count) {
            char detail[256];
            snprintf(detail, sizeof(detail),
                     "req_count %u != iface->method_count %d",
                     (unsigned)desc->req_count, desc->iface->method_count);
            fail(i, name, detail);
        }
        if (desc->iface->event_count < 0 ||
            (uint32_t)desc->iface->event_count != desc->event_count) {
            char detail[256];
            snprintf(detail, sizeof(detail),
                     "event_count %u != iface->event_count %d",
                     (unsigned)desc->event_count, desc->iface->event_count);
            fail(i, name, detail);
        }
        if (desc->req_count > 0u && desc->reqs == NULL) {
            fail(i, name, "req_count > 0 but reqs metadata is NULL");
        }
        if (desc->req_count == 0u && desc->reqs != NULL) {
            fail(i, name, "req_count == 0 but reqs metadata is non-NULL");
        }
        if (desc->req_count > 0u && desc->iface->methods == NULL) {
            fail(i, name, "method_count > 0 but methods array is NULL");
        }
        if (desc->event_count > 0u && desc->iface->events == NULL) {
            fail(i, name, "event_count > 0 but events array is NULL");
        }

        /* find_iface roundtrip. */
        int32_t found = vein_wl_find_iface(name);
        if (found != (int32_t)i) {
            char detail[256];
            snprintf(detail, sizeof(detail),
                     "vein_wl_find_iface(\"%s\") == %d, expected %u",
                     name, (int)found, (unsigned)i);
            fail(i, name, detail);
        }

        /* Request metadata + signatures. */
        for (uint32_t r = 0; r < desc->req_count && desc->iface->methods != NULL; r++) {
            const struct wl_message *msg = &desc->iface->methods[r];
            const VeinWlReqMeta *meta = &desc->reqs[r];
            check_message_args(i, name, msg->name, msg, "request");

            if (meta->is_destructor > 1u) {
                char detail[256];
                snprintf(detail, sizeof(detail),
                         "request '%s' is_destructor=%u not 0/1",
                         msg->name ? msg->name : "(null)",
                         (unsigned)meta->is_destructor);
                fail(i, name, detail);
            }
            if (meta->is_registry_bind > 1u) {
                char detail[256];
                snprintf(detail, sizeof(detail),
                         "request '%s' is_registry_bind=%u not 0/1",
                         msg->name ? msg->name : "(null)",
                         (unsigned)meta->is_registry_bind);
                fail(i, name, detail);
            }

            if (msg->signature == NULL) {
                continue;
            }
            SigInfo sig = parse_signature(msg->signature);

            if (meta->new_id_arg_index < -1) {
                fail(i, name, "new_id_arg_index < -1");
            }
            if (meta->new_id_iface_idx < -1) {
                fail(i, name, "new_id_iface_idx < -1");
            }

            if (sig.npos == -2) {
                fail(i, name, "request signature has more than one new_id ('n') arg");
            } else if (sig.npos >= 0) {
                if (meta->new_id_arg_index < 0 ||
                    (uint32_t)meta->new_id_arg_index >= sig.arg_count) {
                    char detail[256];
                    snprintf(detail, sizeof(detail),
                             "request '%s' new_id_arg_index=%d out of range for %u args",
                             msg->name ? msg->name : "(null)",
                             (int)meta->new_id_arg_index, (unsigned)sig.arg_count);
                    fail(i, name, detail);
                }

                if (is_registry_bind(desc, msg)) {
                    /*
                     * wl_registry.bind is special: wayland.xml has 2 args
                     * (name, new_id id), while the generated wire signature
                     * "usun" includes the scanner-injected interface string
                     * and version. VeinWlReqMeta records the XML arg index (1)
                     * and leaves new_id_iface_idx=-1 because the interface is
                     * chosen dynamically by the client's interface string.
                     */
                    if (meta->is_registry_bind != 1u) {
                        fail(i, name, "wl_registry.bind must have is_registry_bind == 1");
                    }
                    if (strcmp(msg->signature, "usun") != 0 || sig.arg_count != 4u ||
                        sig.npos != 3) {
                        fail(i, name,
                             "wl_registry.bind must have wire signature \"usun\" with 'n' at 3");
                    }
                    if (meta->new_id_arg_index != 1) {
                        char detail[256];
                        snprintf(detail, sizeof(detail),
                                 "wl_registry.bind new_id_arg_index=%d, expected XML arg index 1",
                                 (int)meta->new_id_arg_index);
                        fail(i, name, detail);
                    }
                    if (meta->new_id_iface_idx != -1) {
                        fail(i, name,
                             "wl_registry.bind new_id_iface_idx must be dynamic (-1)");
                    }
                } else {
                    if ((int)meta->new_id_arg_index != sig.npos) {
                        char detail[256];
                        snprintf(detail, sizeof(detail),
                                 "request '%s' new_id_arg_index=%d != 'n' position %d in \"%s\"",
                                 msg->name ? msg->name : "(null)",
                                 (int)meta->new_id_arg_index, sig.npos, msg->signature);
                        fail(i, name, detail);
                    }
                    if (meta->new_id_iface_idx < 0 ||
                        (uint32_t)meta->new_id_iface_idx >= VEIN_WL_IFACE_COUNT) {
                        char detail[256];
                        snprintf(detail, sizeof(detail),
                                 "request '%s' new_id_iface_idx=%d out of bounds [0,%u)",
                                 msg->name ? msg->name : "(null)",
                                 (int)meta->new_id_iface_idx, (unsigned)VEIN_WL_IFACE_COUNT);
                        fail(i, name, detail);
                    } else if (msg->types != NULL &&
                               msg->types[sig.npos] !=
                                   vein_wl_ifaces[meta->new_id_iface_idx].iface) {
                        char detail[256];
                        snprintf(detail, sizeof(detail),
                                 "request '%s' new_id type pointer does not match iface idx %d",
                                 msg->name ? msg->name : "(null)",
                                 (int)meta->new_id_iface_idx);
                        fail(i, name, detail);
                    }
                }
            } else {
                /* No 'n' argument in the signature: new_id metadata must be unset. */
                if (meta->new_id_arg_index != -1) {
                    char detail[256];
                    snprintf(detail, sizeof(detail),
                             "request '%s' has no 'n' but new_id_arg_index=%d",
                             msg->name ? msg->name : "(null)",
                             (int)meta->new_id_arg_index);
                    fail(i, name, detail);
                }
                if (meta->new_id_iface_idx != -1) {
                    char detail[256];
                    snprintf(detail, sizeof(detail),
                             "request '%s' has no 'n' but new_id_iface_idx=%d",
                             msg->name ? msg->name : "(null)",
                             (int)meta->new_id_iface_idx);
                    fail(i, name, detail);
                }
            }
        }

        /* Event signatures. */
        for (uint32_t e = 0; e < desc->event_count && desc->iface->events != NULL; e++) {
            const struct wl_message *msg = &desc->iface->events[e];
            check_message_args(i, name, msg->name, msg, "event");
        }
    }

    /* Second pass: interface name uniqueness and registry-bind flag uniqueness. */
    uint32_t registry_bind_count = 0u;
    for (uint32_t i = 0; i < VEIN_WL_IFACE_COUNT; i++) {
        const VeinWlIfaceDesc *desc = &vein_wl_ifaces[i];
        if (desc->iface == NULL || desc->iface->name == NULL || desc->iface->name[0] == '\0') {
            continue;
        }
        for (uint32_t j = 0; j < i; j++) {
            const VeinWlIfaceDesc *prev = &vein_wl_ifaces[j];
            if (prev->iface != NULL && prev->iface->name != NULL &&
                strcmp(prev->iface->name, desc->iface->name) == 0) {
                char detail[256];
                snprintf(detail, sizeof(detail),
                         "duplicate interface name \"%s\" (also at index %u)",
                         desc->iface->name, (unsigned)j);
                fail(i, desc->iface->name, detail);
            }
        }

        if (desc->reqs != NULL) {
            for (uint32_t r = 0; r < desc->req_count && desc->iface->methods != NULL; r++) {
                const VeinWlReqMeta *meta = &desc->reqs[r];
                if (meta->is_registry_bind == 0u) {
                    continue;
                }
                const struct wl_message *msg = &desc->iface->methods[r];
                if (meta->is_registry_bind != 1u || !is_registry_bind(desc, msg)) {
                    char detail[256];
                    snprintf(detail, sizeof(detail),
                             "is_registry_bind set on unexpected item '%s'",
                             msg->name ? msg->name : "(null)");
                    fail(i, desc->iface->name, detail);
                }
                registry_bind_count++;
            }
        }
    }
    if (registry_bind_count != 1u) {
        fail(VEIN_IFACE_wl_registry, "wl_registry",
             registry_bind_count == 0u
                 ? "no request has is_registry_bind == 1 (expected wl_registry.bind)"
                 : "more than one request has is_registry_bind == 1");
    }
    {
        const VeinWlIfaceDesc *reg = &vein_wl_ifaces[VEIN_IFACE_wl_registry];
        if (reg->reqs == NULL || reg->iface == NULL || reg->iface->methods == NULL ||
            reg->iface->name == NULL || strcmp(reg->iface->name, "wl_registry") != 0 ||
            strcmp(reg->iface->methods[0].name ? reg->iface->methods[0].name : "", "bind") != 0 ||
            reg->reqs[0].is_registry_bind != 1u) {
            fail(VEIN_IFACE_wl_registry, "wl_registry",
                 "wl_registry.bind is not marked is_registry_bind == 1");
        }
    }

    /* find_iface negative cases. */
    if (vein_wl_find_iface(NULL) != -1) {
        fail(0u, "(find_iface)", "vein_wl_find_iface(NULL) != -1");
    }
    if (vein_wl_find_iface("") != -1) {
        fail(0u, "(find_iface)", "vein_wl_find_iface(\"\") != -1");
    }
    if (vein_wl_find_iface("wl_display_unknown_interface") != -1) {
        fail(0u, "(find_iface)", "vein_wl_find_iface(unknown) != -1");
    }
    if (vein_wl_find_iface("wl_displayX") != -1) {
        fail(0u, "(find_iface)", "vein_wl_find_iface(wl_displayX) != -1");
    }

    if (g_failures != 0) {
        fprintf(stderr, "c_wl_protocols_gen_verify: %d failure(s)\n", g_failures);
        return 1;
    }
    printf("c_wl_protocols_gen_verify: OK (%u interfaces, %u registry-bind)\n",
           (unsigned)VEIN_WL_IFACE_COUNT, (unsigned)registry_bind_count);
    return 0;
}
