/*
 * SPDX-License-Identifier: MIT
 *
 * ASan/UBSan SPIR-V + ABI validator for pkg/vein/c/vein_vulkan_spv.h.
 *
 * Validates all seven embedded shader modules:
 *   - SPIR-V magic (0x07230203), version (0x00010000), non-zero ID bound
 *   - *_bytes is 4-byte aligned and matches the array's sizeof
 *   - every instruction's word-count fits inside the module and the walk
 *     consumes the module exactly (no trailing/truncated words)
 * And compile-time checks of the ABI constants used across vein headers:
 *   - sizeof(VeinVkPush) == 128
 *   - VEIN_MAX_DMABUF_PLANES == VEIN_GLES_MAX_PLANES == VEIN_VK_MAX_PLANES == 4
 */
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>

#include "vein_drm_gbm.h"
#include "vein_gles.h"
#include "vein_vulkan.h"
#include "vein_vulkan_spv.h"

_Static_assert(sizeof(VeinVkPush) == 128,
	"VeinVkPush must be exactly 128 bytes");
_Static_assert(VEIN_MAX_DMABUF_PLANES == 4, "VEIN_MAX_DMABUF_PLANES must be 4");
_Static_assert(VEIN_GLES_MAX_PLANES == 4, "VEIN_GLES_MAX_PLANES must be 4");
_Static_assert(VEIN_VK_MAX_PLANES == 4, "VEIN_VK_MAX_PLANES must be 4");

#define SPV_MAGIC 0x07230203u
#define SPV_VERSION_1_0 0x00010000u
#define SPV_HEADER_WORDS 5u
#define SPV_MAX_OPCODE 0xFFFFu

typedef struct {
	const char *name;
	const uint32_t *words;
	size_t bytes;
	size_t array_size;
} SpvModule;

#define SPV_MODULE(sym) { #sym, (sym), (sym##_bytes), sizeof(sym) }

static int validate_module(const SpvModule *m)
{
	int errors = 0;

	if (m->bytes % 4u != 0u) {
		fprintf(stderr, "FAIL %s: byte count %zu is not a multiple of 4\n",
			m->name, m->bytes);
		errors++;
	}
	if (m->bytes != m->array_size) {
		fprintf(stderr, "FAIL %s: %s_bytes (%zu) != sizeof(%s) (%zu)\n",
			m->name, m->name, m->bytes, m->name, m->array_size);
		errors++;
	}
	if (m->bytes < (size_t)SPV_HEADER_WORDS * sizeof(uint32_t)) {
		fprintf(stderr,
			"FAIL %s: module too short for a SPIR-V header (%zu bytes)\n",
			m->name, m->bytes);
		return errors + 1;
	}

	size_t nwords = m->bytes / sizeof(uint32_t);
	if (nwords < SPV_HEADER_WORDS) {
		fprintf(stderr, "FAIL %s: %zu words < %u header words\n", m->name,
			nwords, SPV_HEADER_WORDS);
		return errors + 1;
	}

	uint32_t magic = m->words[0];
	uint32_t version = m->words[1];
	uint32_t id_bound = m->words[3];
	uint32_t schema = m->words[4];

	if (magic != SPV_MAGIC) {
		fprintf(stderr, "FAIL %s: magic 0x%08x != 0x%08x\n", m->name, magic,
			SPV_MAGIC);
		errors++;
	}
	if (version != SPV_VERSION_1_0) {
		fprintf(stderr, "FAIL %s: version 0x%08x != 0x%08x\n", m->name, version,
			SPV_VERSION_1_0);
		errors++;
	}
	if (id_bound == 0u) {
		fprintf(stderr, "FAIL %s: ID bound must be non-zero\n", m->name);
		errors++;
	}
	if (schema != 0u) {
		fprintf(stderr, "FAIL %s: reserved schema word is 0x%08x, expected 0\n",
			m->name, schema);
		errors++;
	}

	size_t i = SPV_HEADER_WORDS;
	size_t instructions = 0;
	int walk_ok = 1;
	while (i < nwords) {
		uint32_t first = m->words[i];
		uint32_t word_count = first >> 16;
		uint32_t opcode = first & SPV_MAX_OPCODE;

		if (word_count == 0u) {
			fprintf(stderr,
				"FAIL %s: instruction %zu at word %zu has zero word count (opcode 0x%x)\n",
				m->name, instructions, i, opcode);
			errors++;
			walk_ok = 0;
			break;
		}
		if ((size_t)word_count > nwords - i) {
			fprintf(stderr,
				"FAIL %s: instruction %zu at word %zu needs %u words, only %zu remain\n",
				m->name, instructions, i, word_count, nwords - i);
			errors++;
			walk_ok = 0;
			break;
		}
		i += (size_t)word_count;
		instructions++;
	}
	if (walk_ok && i != nwords) {
		fprintf(stderr,
			"FAIL %s: instruction walk ended at word %zu, expected %zu\n",
			m->name, i, nwords);
		errors++;
		walk_ok = 0;
	}
	if (instructions == 0u) {
		fprintf(stderr, "FAIL %s: module contains no instructions\n", m->name);
		errors++;
	}

	if (errors == 0) {
		printf(
			"PASS %-28s bytes=%5zu words=%4zu id_bound=%4u instructions=%3zu\n",
			m->name, m->bytes, nwords, id_bound, instructions);
	}
	return errors;
}

int main(void)
{
	const SpvModule modules[] = {
		SPV_MODULE(vein_vk_spv_quad_vert),
		SPV_MODULE(vein_vk_spv_solid_frag),
		SPV_MODULE(vein_vk_spv_solid_lut_frag),
		SPV_MODULE(vein_vk_spv_texture_frag),
		SPV_MODULE(vein_vk_spv_texture_lut_frag),
		SPV_MODULE(vein_vk_spv_blur_frag),
		SPV_MODULE(vein_vk_spv_blur_lut_frag),
	};
	const size_t nmodules = sizeof(modules) / sizeof(modules[0]);

	int failures = 0;
	for (size_t i = 0; i < nmodules; i++) {
		failures += validate_module(&modules[i]);
	}

	if (failures != 0) {
		fprintf(stderr,
			"FAILED: %d SPIR-V/ABI validation error(s) across %zu modules\n",
			failures, nmodules);
		return 1;
	}
	printf("OK: %zu/%zu SPIR-V modules validated; ABI static asserts passed\n",
		nmodules, nmodules);
	return 0;
}
