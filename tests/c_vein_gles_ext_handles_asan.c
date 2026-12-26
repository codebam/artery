/*
 * SPDX-License-Identifier: MIT
 *
 * Standalone ASan/UBSan harness for pkg/vein/c/vein_gles.c using fake
 * EGL/GLES/GBM stubs. Covers:
 *   - ext_has() token boundaries ("EXT_foo" vs "EXT_foo_bar", delimiters, NULL)
 *   - mk_h()/get_ctx()/get_fbo()/get_tex() stale-generation rejection across
 *     destroy + slot reuse (contexts, FBOs, textures)
 *   - vein_gles_query_dmabuf_formats(): priority ordering, dedup, LINEAR
 *     preference, external_only filtering, fallback, max_pairs truncation
 *   - invalid-argument guards across the public GLES API
 *
 * The production translation unit is included directly so the static helpers
 * and lifecycle state machines are exercised as compiled.
 *
 * Build:
 *   clang -std=c11 -Wall -Wextra -fsanitize=address,undefined \
 *     -fno-omit-frame-pointer -Ipkg/vein/c \
 *     $(pkg-config --cflags egl glesv2 gbm libdrm) \
 *     tests/c_vein_gles_ext_handles_asan.c -o /tmp/t_gles_ext_handles
 */
#define _POSIX_C_SOURCE 200809L
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

#include "vein_gles.c"

/* ---------------- test harness helpers ---------------- */

static int g_checks = 0;
static int g_failures = 0;

#define CHECK(cond) \
	do { \
		g_checks++; \
		if (!(cond)) { \
			g_failures++; \
			fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
		} \
	} while (0)

/* ---------------- fake EGL state ---------------- */

static const char *k_client_exts_default =
	"EGL_MESA_platform_surfaceless EGL_MESA_platform_gbm";
static const char *k_display_exts_default =
	"EGL_KHR_surfaceless_context EGL_EXT_image_dma_buf_import "
	"EGL_EXT_image_dma_buf_import_modifiers EGL_MESA_image_dma_buf_export";

static EGLDisplay g_fake_dpy = (EGLDisplay)(uintptr_t)0x1000;
static EGLConfig g_fake_cfg = (EGLConfig)(uintptr_t)0x2000;
static EGLContext g_fake_ctx = (EGLContext)(uintptr_t)0x3000;
static EGLSurface g_fake_surf = (EGLSurface)(uintptr_t)0x4000;
static EGLImageKHR g_fake_image = (EGLImageKHR)(uintptr_t)0x5000;

static const char *g_client_exts = NULL; /* initialized in main */
static const char *g_display_exts = NULL;
static int g_platform_display_null = 0;
static int g_fail_get_platform_proc = 0;
static int g_egl_init_fail = 0;

static int g_create_image_calls = 0;
static int g_destroy_image_calls = 0;
static int g_egl_target_texture_calls = 0;
static int g_create_image_fail = 0;
static int g_export_query_fail = 0;
static int g_export_query_num_planes = 1;
static int g_export_mesa_fail = 0;

/* Format/modifier query configuration. */
static const EGLint *g_query_formats = NULL;
static EGLint g_query_format_count = 0;
static int g_query_formats_fail = 0;
static int g_query_formats_second_fail = 0;

static const EGLuint64KHR *g_mods = NULL;
static const EGLBoolean *g_mods_ext_only = NULL;
static EGLint g_mod_count = 0;
static EGLint g_mods_only_for_format = -1;
static int g_mod_count_fail = 0;
static int g_mod_zero_count = 0;
static int g_mod_second_fail = 0;

/* ---------------- fake GLES state ---------------- */

static GLuint g_next_gl_id = 1;
static const char *g_gl_exts = "GL_OES_EGL_image_external_essl3";

/* ---------------- fake GBM state ---------------- */

static struct gbm_device *g_fake_gbm = (struct gbm_device *)(uintptr_t)0x6000;
static struct gbm_bo *g_fake_bo = (struct gbm_bo *)(uintptr_t)0x7000;
static int g_gbm_create_device_fail = 0;
static int g_gbm_bo_create_fail = 0;
static int g_gbm_get_fd_fail = 0;
static int g_gbm_create_device_calls = 0;
static int g_gbm_device_destroy_calls = 0;
static int g_gbm_bo_create_calls = 0;
static int g_gbm_bo_destroy_calls = 0;

/* ---------------- EGL stubs ---------------- */

static EGLDisplay stub_eglGetPlatformDisplayEXT(EGLenum platform,
	void *native_display, const EGLint *attrib_list)
{
	(void)platform;
	(void)native_display;
	(void)attrib_list;
	if (g_platform_display_null) {
		return EGL_NO_DISPLAY;
	}
	return g_fake_dpy;
}

static EGLImageKHR stub_eglCreateImageKHR(EGLDisplay dpy, EGLContext ctx,
	EGLenum target, EGLClientBuffer buffer, const EGLint *attrib_list)
{
	(void)dpy;
	(void)ctx;
	(void)target;
	(void)buffer;
	(void)attrib_list;
	g_create_image_calls++;
	if (g_create_image_fail) {
		return EGL_NO_IMAGE_KHR;
	}
	return g_fake_image;
}

static EGLBoolean stub_eglDestroyImageKHR(EGLDisplay dpy, EGLImageKHR image)
{
	(void)dpy;
	(void)image;
	g_destroy_image_calls++;
	return EGL_TRUE;
}

static void stub_glEGLImageTargetTexture2DOES(GLenum target,
	GLeglImageOES image)
{
	(void)target;
	(void)image;
	g_egl_target_texture_calls++;
}

static EGLBoolean stub_eglExportDMABUFImageQueryMESA(EGLDisplay dpy,
	EGLImageKHR image, int *fourcc, int *num_planes, EGLuint64KHR *modifiers)
{
	(void)dpy;
	(void)image;
	if (g_export_query_fail) {
		return EGL_FALSE;
	}
	if (fourcc) {
		*fourcc = (int)DRM_FORMAT_ARGB8888;
	}
	if (num_planes) {
		*num_planes = g_export_query_num_planes;
	}
	if (modifiers) {
		*modifiers = (EGLuint64KHR)DRM_FORMAT_MOD_LINEAR;
	}
	return EGL_TRUE;
}

static EGLBoolean stub_eglExportDMABUFImageMESA(EGLDisplay dpy,
	EGLImageKHR image, int *fds, EGLint *strides, EGLint *offsets)
{
	(void)dpy;
	(void)image;
	if (g_export_mesa_fail) {
		return EGL_FALSE;
	}
	int fd = open("/dev/null", O_RDONLY);
	if (fd < 0) {
		return EGL_FALSE;
	}
	if (fds) {
		*fds = fd;
	} else {
		close(fd);
	}
	if (strides) {
		*strides = 256;
	}
	if (offsets) {
		*offsets = 0;
	}
	return EGL_TRUE;
}

static EGLBoolean stub_eglQueryDmaBufFormatsEXT(EGLDisplay dpy,
	EGLint max_formats, EGLint *formats, EGLint *num_formats)
{
	(void)dpy;
	if (g_query_formats_fail) {
		if (num_formats) {
			*num_formats = 0;
		}
		return EGL_FALSE;
	}
	if (max_formats == 0 || formats == NULL) {
		if (num_formats) {
			*num_formats = g_query_format_count;
		}
		return EGL_TRUE;
	}
	if (g_query_formats_second_fail) {
		if (num_formats) {
			*num_formats = 0;
		}
		return EGL_FALSE;
	}
	EGLint n = g_query_format_count;
	if (n > max_formats) {
		n = max_formats;
	}
	for (EGLint i = 0; i < n; i++) {
		formats[i] = g_query_formats[i];
	}
	if (num_formats) {
		*num_formats = n;
	}
	return EGL_TRUE;
}

static EGLBoolean stub_eglQueryDmaBufModifiersEXT(EGLDisplay dpy, EGLint format,
	EGLint max_modifiers, EGLuint64KHR *modifiers, EGLBoolean *external_only,
	EGLint *num_modifiers)
{
	(void)dpy;
	if (g_mods_only_for_format >= 0 && format != g_mods_only_for_format) {
		if (num_modifiers) {
			*num_modifiers = 0;
		}
		return EGL_TRUE;
	}
	if (g_mod_count_fail) {
		if (num_modifiers) {
			*num_modifiers = 0;
		}
		return EGL_FALSE;
	}
	if (g_mod_zero_count) {
		if (num_modifiers) {
			*num_modifiers = 0;
		}
		return EGL_TRUE;
	}
	if (max_modifiers == 0 || modifiers == NULL) {
		if (num_modifiers) {
			*num_modifiers = g_mod_count;
		}
		return EGL_TRUE;
	}
	if (g_mod_second_fail) {
		if (num_modifiers) {
			*num_modifiers = 0;
		}
		return EGL_FALSE;
	}
	EGLint n = g_mod_count;
	if (n > max_modifiers) {
		n = max_modifiers;
	}
	for (EGLint i = 0; i < n; i++) {
		modifiers[i] = g_mods ? g_mods[i] : DRM_FORMAT_MOD_LINEAR;
		if (external_only) {
			external_only[i] = g_mods_ext_only ? g_mods_ext_only[i] : EGL_FALSE;
		}
	}
	if (num_modifiers) {
		*num_modifiers = n;
	}
	return EGL_TRUE;
}

EGLBoolean eglInitialize(EGLDisplay dpy, EGLint *major, EGLint *minor)
{
	(void)dpy;
	if (g_egl_init_fail) {
		return EGL_FALSE;
	}
	if (major) {
		*major = 1;
	}
	if (minor) {
		*minor = 5;
	}
	return EGL_TRUE;
}

EGLBoolean eglBindAPI(EGLenum api)
{
	(void)api;
	return EGL_TRUE;
}

EGLBoolean eglTerminate(EGLDisplay dpy)
{
	(void)dpy;
	return EGL_TRUE;
}

EGLBoolean eglChooseConfig(EGLDisplay dpy, const EGLint *attrib_list,
	EGLConfig *configs, EGLint config_size, EGLint *num_config)
{
	(void)dpy;
	(void)attrib_list;
	if (configs && config_size > 0) {
		configs[0] = g_fake_cfg;
	}
	if (num_config) {
		*num_config = 1;
	}
	return EGL_TRUE;
}

EGLContext eglCreateContext(EGLDisplay dpy, EGLConfig config,
	EGLContext share_context, const EGLint *attrib_list)
{
	(void)dpy;
	(void)config;
	(void)share_context;
	(void)attrib_list;
	return g_fake_ctx;
}

EGLSurface eglCreatePbufferSurface(EGLDisplay dpy, EGLConfig config,
	const EGLint *attrib_list)
{
	(void)dpy;
	(void)config;
	(void)attrib_list;
	return g_fake_surf;
}

const char *eglQueryString(EGLDisplay dpy, EGLint name)
{
	if (name != EGL_EXTENSIONS) {
		return NULL;
	}
	return (dpy == EGL_NO_DISPLAY) ? g_client_exts : g_display_exts;
}

EGLBoolean eglMakeCurrent(EGLDisplay dpy, EGLSurface draw, EGLSurface read,
	EGLContext ctx)
{
	(void)dpy;
	(void)draw;
	(void)read;
	(void)ctx;
	return EGL_TRUE;
}

EGLBoolean eglDestroySurface(EGLDisplay dpy, EGLSurface surface)
{
	(void)dpy;
	(void)surface;
	return EGL_TRUE;
}

EGLBoolean eglDestroyContext(EGLDisplay dpy, EGLContext ctx)
{
	(void)dpy;
	(void)ctx;
	return EGL_TRUE;
}

static __eglMustCastToProperFunctionPointerType to_egl_proc(void *fn)
{
	union {
		void *obj;
		__eglMustCastToProperFunctionPointerType proc;
	} u;
	u.obj = fn;
	return u.proc;
}

__eglMustCastToProperFunctionPointerType eglGetProcAddress(const char *procname)
{
	if (!procname) {
		return NULL;
	}
	if (strcmp(procname, "eglGetPlatformDisplayEXT") == 0) {
		return g_fail_get_platform_proc
			? NULL
			: to_egl_proc((void *)stub_eglGetPlatformDisplayEXT);
	}
	if (strcmp(procname, "eglCreateImageKHR") == 0) {
		return to_egl_proc((void *)stub_eglCreateImageKHR);
	}
	if (strcmp(procname, "eglDestroyImageKHR") == 0) {
		return to_egl_proc((void *)stub_eglDestroyImageKHR);
	}
	if (strcmp(procname, "glEGLImageTargetTexture2DOES") == 0) {
		return to_egl_proc((void *)stub_glEGLImageTargetTexture2DOES);
	}
	if (strcmp(procname, "eglExportDMABUFImageQueryMESA") == 0) {
		return to_egl_proc((void *)stub_eglExportDMABUFImageQueryMESA);
	}
	if (strcmp(procname, "eglExportDMABUFImageMESA") == 0) {
		return to_egl_proc((void *)stub_eglExportDMABUFImageMESA);
	}
	if (strcmp(procname, "eglQueryDmaBufFormatsEXT") == 0) {
		return to_egl_proc((void *)stub_eglQueryDmaBufFormatsEXT);
	}
	if (strcmp(procname, "eglQueryDmaBufModifiersEXT") == 0) {
		return to_egl_proc((void *)stub_eglQueryDmaBufModifiersEXT);
	}
	return NULL;
}

/* ---------------- GLES stubs ---------------- */

void glActiveTexture(GLenum texture)
{
	(void)texture;
}

void glAttachShader(GLuint program, GLuint shader)
{
	(void)program;
	(void)shader;
}

void glBindFramebuffer(GLenum target, GLuint framebuffer)
{
	(void)target;
	(void)framebuffer;
}

void glBindTexture(GLenum target, GLuint texture)
{
	(void)target;
	(void)texture;
}

void glBindVertexArray(GLuint array)
{
	(void)array;
}

void glBlendFunc(GLenum sfactor, GLenum dfactor)
{
	(void)sfactor;
	(void)dfactor;
}

void glBlitFramebuffer(GLint srcX0, GLint srcY0, GLint srcX1, GLint srcY1,
	GLint dstX0, GLint dstY0, GLint dstX1, GLint dstY1, GLbitfield mask,
	GLenum filter)
{
	(void)srcX0;
	(void)srcY0;
	(void)srcX1;
	(void)srcY1;
	(void)dstX0;
	(void)dstY0;
	(void)dstX1;
	(void)dstY1;
	(void)mask;
	(void)filter;
}

GLenum glCheckFramebufferStatus(GLenum target)
{
	(void)target;
	return GL_FRAMEBUFFER_COMPLETE;
}

void glClear(GLbitfield mask)
{
	(void)mask;
}

void glClearColor(GLfloat red, GLfloat green, GLfloat blue, GLfloat alpha)
{
	(void)red;
	(void)green;
	(void)blue;
	(void)alpha;
}

void glCompileShader(GLuint shader)
{
	(void)shader;
}

GLuint glCreateProgram(void)
{
	return g_next_gl_id++;
}

GLuint glCreateShader(GLenum type)
{
	(void)type;
	return g_next_gl_id++;
}

void glDeleteFramebuffers(GLsizei n, const GLuint *framebuffers)
{
	(void)n;
	(void)framebuffers;
}

void glDeleteProgram(GLuint program)
{
	(void)program;
}

void glDeleteShader(GLuint shader)
{
	(void)shader;
}

void glDeleteTextures(GLsizei n, const GLuint *textures)
{
	(void)n;
	(void)textures;
}

void glDeleteVertexArrays(GLsizei n, const GLuint *arrays)
{
	(void)n;
	(void)arrays;
}

void glDisable(GLenum cap)
{
	(void)cap;
}

void glDrawArrays(GLenum mode, GLint first, GLsizei count)
{
	(void)mode;
	(void)first;
	(void)count;
}

void glEnable(GLenum cap)
{
	(void)cap;
}

void glFinish(void)
{
}

void glFramebufferTexture2D(GLenum target, GLenum attachment, GLenum textarget,
	GLuint texture, GLint level)
{
	(void)target;
	(void)attachment;
	(void)textarget;
	(void)texture;
	(void)level;
}

void glGenFramebuffers(GLsizei n, GLuint *framebuffers)
{
	if (!framebuffers) {
		return;
	}
	for (GLsizei i = 0; i < n; i++) {
		framebuffers[i] = g_next_gl_id++;
	}
}

void glGenTextures(GLsizei n, GLuint *textures)
{
	if (!textures) {
		return;
	}
	for (GLsizei i = 0; i < n; i++) {
		textures[i] = g_next_gl_id++;
	}
}

void glGenVertexArrays(GLsizei n, GLuint *arrays)
{
	if (!arrays) {
		return;
	}
	for (GLsizei i = 0; i < n; i++) {
		arrays[i] = g_next_gl_id++;
	}
}

GLenum glGetError(void)
{
	return GL_NO_ERROR;
}

void glGetIntegerv(GLenum pname, GLint *data)
{
	if (!data) {
		return;
	}
	if (pname == GL_MAJOR_VERSION) {
		*data = 3;
	} else if (pname == GL_MINOR_VERSION) {
		*data = 0;
	} else {
		*data = 0;
	}
}

void glGetProgramiv(GLuint program, GLenum pname, GLint *params)
{
	(void)program;
	if (!params) {
		return;
	}
	*params = (pname == GL_LINK_STATUS) ? GL_TRUE : 0;
}

void glGetShaderiv(GLuint shader, GLenum pname, GLint *params)
{
	(void)shader;
	if (!params) {
		return;
	}
	*params = (pname == GL_COMPILE_STATUS) ? GL_TRUE : 0;
}

const GLubyte *glGetString(GLenum name)
{
	if (name == GL_EXTENSIONS) {
		return (const GLubyte *)g_gl_exts;
	}
	return NULL;
}

GLint glGetUniformLocation(GLuint program, const GLchar *name)
{
	(void)program;
	(void)name;
	return 0;
}

GLboolean glIsEnabled(GLenum cap)
{
	(void)cap;
	return GL_FALSE;
}

void glLinkProgram(GLuint program)
{
	(void)program;
}

void glPixelStorei(GLenum pname, GLint param)
{
	(void)pname;
	(void)param;
}

void glReadPixels(GLint x, GLint y, GLsizei width, GLsizei height,
	GLenum format, GLenum type, void *pixels)
{
	(void)x;
	(void)y;
	(void)width;
	(void)height;
	(void)format;
	(void)type;
	(void)pixels;
}

void glScissor(GLint x, GLint y, GLsizei width, GLsizei height)
{
	(void)x;
	(void)y;
	(void)width;
	(void)height;
}

void glShaderSource(GLuint shader, GLsizei count, const GLchar *const *string,
	const GLint *length)
{
	(void)shader;
	(void)count;
	(void)string;
	(void)length;
}

void glTexImage2D(GLenum target, GLint level, GLint internalformat,
	GLsizei width, GLsizei height, GLint border, GLenum format, GLenum type,
	const void *pixels)
{
	(void)target;
	(void)level;
	(void)internalformat;
	(void)width;
	(void)height;
	(void)border;
	(void)format;
	(void)type;
	(void)pixels;
}

void glTexParameteri(GLenum target, GLenum pname, GLint param)
{
	(void)target;
	(void)pname;
	(void)param;
}

void glUniform1f(GLint location, GLfloat v0)
{
	(void)location;
	(void)v0;
}

void glUniform1i(GLint location, GLint v0)
{
	(void)location;
	(void)v0;
}

void glUniform2f(GLint location, GLfloat v0, GLfloat v1)
{
	(void)location;
	(void)v0;
	(void)v1;
}

void glUniform4f(GLint location, GLfloat v0, GLfloat v1, GLfloat v2, GLfloat v3)
{
	(void)location;
	(void)v0;
	(void)v1;
	(void)v2;
	(void)v3;
}

void glUseProgram(GLuint program)
{
	(void)program;
}

void glViewport(GLint x, GLint y, GLsizei width, GLsizei height)
{
	(void)x;
	(void)y;
	(void)width;
	(void)height;
}

/* ---------------- GBM stubs ---------------- */

struct gbm_device *gbm_create_device(int fd)
{
	(void)fd;
	g_gbm_create_device_calls++;
	return g_gbm_create_device_fail ? NULL : g_fake_gbm;
}

void gbm_device_destroy(struct gbm_device *gbm)
{
	(void)gbm;
	g_gbm_device_destroy_calls++;
}

struct gbm_bo *gbm_bo_create(struct gbm_device *gbm, uint32_t width,
	uint32_t height, uint32_t format, uint32_t flags)
{
	(void)gbm;
	(void)width;
	(void)height;
	(void)format;
	(void)flags;
	g_gbm_bo_create_calls++;
	return g_gbm_bo_create_fail ? NULL : g_fake_bo;
}

struct gbm_bo *gbm_bo_create_with_modifiers(struct gbm_device *gbm,
	uint32_t width, uint32_t height, uint32_t format, const uint64_t *modifiers,
	const unsigned int count)
{
	(void)gbm;
	(void)width;
	(void)height;
	(void)format;
	(void)modifiers;
	(void)count;
	g_gbm_bo_create_calls++;
	return g_gbm_bo_create_fail ? NULL : g_fake_bo;
}

void gbm_bo_destroy(struct gbm_bo *bo)
{
	(void)bo;
	g_gbm_bo_destroy_calls++;
}

int gbm_bo_get_fd(struct gbm_bo *bo)
{
	(void)bo;
	if (g_gbm_get_fd_fail) {
		return -1;
	}
	return open("/dev/null", O_RDONLY);
}

uint32_t gbm_bo_get_stride(struct gbm_bo *bo)
{
	(void)bo;
	return 256u;
}

uint32_t gbm_bo_get_offset(struct gbm_bo *bo, int plane)
{
	(void)bo;
	(void)plane;
	return 0u;
}

uint64_t gbm_bo_get_modifier(struct gbm_bo *bo)
{
	(void)bo;
	return DRM_FORMAT_MOD_LINEAR;
}

/* ---------------- ext_has boundary tests ---------------- */

static void test_ext_has_boundaries(void)
{
	CHECK(ext_has(NULL, "EGL_EXT_foo") == 0);
	CHECK(ext_has("EGL_EXT_foo", NULL) == 0);
	CHECK(ext_has(NULL, NULL) == 0);
	CHECK(ext_has("", "EGL_EXT_foo") == 0);

	CHECK(ext_has("EGL_EXT_foo", "EGL_EXT_foo") == 1);
	CHECK(ext_has("EGL_EXT_foo ", "EGL_EXT_foo") == 1);
	CHECK(ext_has(" EGL_EXT_foo", "EGL_EXT_foo") == 1);
	CHECK(ext_has("\tEGL_EXT_foo\t", "EGL_EXT_foo") == 1);
	CHECK(ext_has("\nEGL_EXT_foo\n", "EGL_EXT_foo") == 1);
	CHECK(ext_has("EGL_EXT_bar EGL_EXT_foo EGL_EXT_baz", "EGL_EXT_foo") == 1);
	CHECK(ext_has("EGL_EXT_foo EGL_EXT_foo_bar", "EGL_EXT_foo") == 1);
	CHECK(ext_has("EGL_EXT_foo EGL_EXT_foo_bar", "EGL_EXT_foo_bar") == 1);

	/* Prefix must not match when the longer token continues without a delimiter. */
	CHECK(ext_has("EGL_EXT_foo_bar", "EGL_EXT_foo") == 0);
	CHECK(ext_has("EGL_EXT_foobar", "EGL_EXT_foo") == 0);
	CHECK(ext_has("XEGL_EXT_foo", "EGL_EXT_foo") == 0);
	CHECK(ext_has("EGL_EXT_foo-bar", "EGL_EXT_foo") == 0);
	CHECK(ext_has("EGL_EXT_foo EGL_EXT_foo_bar", "EGL_EXT_") == 0);
	CHECK(ext_has("EGL_EXT_foo_bar", "EGL_EXT_foo_bar_baz") == 0);

	/* First substring hit is a prefix; the scan must continue to the exact hit. */
	CHECK(ext_has("EGL_EXT_foo_bar EGL_EXT_foo", "EGL_EXT_foo") == 1);
	CHECK(
		ext_has("EGL_EXT_foo_bar_baz EGL_EXT_foo_bar", "EGL_EXT_foo_bar") == 1);
}

/* ---------------- dmabuf format query tests ---------------- */

static void reset_query_state(void)
{
	g_query_formats = NULL;
	g_query_format_count = 0;
	g_query_formats_fail = 0;
	g_query_formats_second_fail = 0;
	g_mods = NULL;
	g_mods_ext_only = NULL;
	g_mod_count = 0;
	g_mods_only_for_format = -1;
	g_mod_count_fail = 0;
	g_mod_zero_count = 0;
	g_mod_second_fail = 0;
}

static void configure_query(GlesCtx *c, int has_modifiers, int formats_proc,
	int mods_proc)
{
	reset_query_state();
	c->has_dmabuf_modifiers = has_modifiers ? 1u : 0u;
	c->p_eglQueryDmaBufFormatsEXT =
		formats_proc ? stub_eglQueryDmaBufFormatsEXT : NULL;
	c->p_eglQueryDmaBufModifiersEXT =
		mods_proc ? stub_eglQueryDmaBufModifiersEXT : NULL;
}

static int pairs_are_unique(const uint32_t *f, const uint64_t *m, uint32_t n)
{
	for (uint32_t i = 0; i < n; i++) {
		for (uint32_t j = i + 1u; j < n; j++) {
			if (f[i] == f[j] && m[i] == m[j]) {
				return 0;
			}
		}
	}
	return 1;
}

static void check_pairs(const char *label, int32_t got, const uint32_t *f,
	const uint64_t *m, int32_t exp_count, const uint32_t *exp_f,
	const uint64_t *exp_m)
{
	g_checks++;
	if (got != exp_count) {
		g_failures++;
		fprintf(stderr, "FAIL %s: count=%d expected=%d\n", label, (int)got,
			(int)exp_count);
		return;
	}
	for (int32_t i = 0; i < exp_count; i++) {
		g_checks++;
		if (f[i] != exp_f[i] || m[i] != exp_m[i]) {
			g_failures++;
			fprintf(stderr,
				"FAIL %s[%d]: got (0x%08x, 0x%llx) expected (0x%08x, 0x%llx)\n",
				label, (int)i, f[i], (unsigned long long)m[i], exp_f[i],
				(unsigned long long)exp_m[i]);
		}
	}
}

static void test_dmabuf_format_queries(uint64_t ctx)
{
	GlesCtx *c = get_ctx(ctx);
	CHECK(c != NULL);
	if (!c) {
		return;
	}

	uint32_t out_f[64];
	uint64_t out_m[64];

	/* pair_already_emitted direct checks. */
	const uint32_t pf[2] = { DRM_FORMAT_XRGB8888, DRM_FORMAT_ARGB8888 };
	const uint64_t pm[2] = { DRM_FORMAT_MOD_LINEAR, 0x1234ULL };
	CHECK(pair_already_emitted(pf, pm, 2u, DRM_FORMAT_XRGB8888,
			  DRM_FORMAT_MOD_LINEAR) == 1);
	CHECK(
		pair_already_emitted(pf, pm, 2u, DRM_FORMAT_ARGB8888, 0x1234ULL) == 1);
	CHECK(
		pair_already_emitted(pf, pm, 2u, DRM_FORMAT_XRGB8888, 0x1234ULL) == 0);
	CHECK(pair_already_emitted(pf, pm, 0u, DRM_FORMAT_XRGB8888,
			  DRM_FORMAT_MOD_LINEAR) == 0);

	/* Standard modifier mix: LINEAR, TILED, external-only, MOD_A, duplicate LINEAR. */
	static const EGLuint64KHR k_mods_std[5] = {
		0x1ULL,
		(EGLuint64KHR)DRM_FORMAT_MOD_LINEAR,
		0x2ULL,
		0x3ULL,
		(EGLuint64KHR)DRM_FORMAT_MOD_LINEAR,
	};
	static const EGLBoolean k_ext_std[5] = {
		EGL_FALSE,
		EGL_FALSE,
		EGL_TRUE,
		EGL_FALSE,
		EGL_FALSE,
	};
	static const EGLint k_fmts_prio[] = {
		DRM_FORMAT_NV12,
		DRM_FORMAT_ABGR8888,
		DRM_FORMAT_XRGB8888,
		DRM_FORMAT_ARGB8888,
		DRM_FORMAT_XBGR8888,
		DRM_FORMAT_XRGB8888,
		DRM_FORMAT_ARGB2101010,
	};
	static const uint32_t k_expected_fourccs[6] = {
		DRM_FORMAT_XRGB8888,
		DRM_FORMAT_ARGB8888,
		DRM_FORMAT_XBGR8888,
		DRM_FORMAT_ABGR8888,
		DRM_FORMAT_ARGB2101010,
		DRM_FORMAT_NV12,
	};
	static const uint64_t k_expected_mods[3] = {
		DRM_FORMAT_MOD_LINEAR,
		0x1ULL,
		0x3ULL,
	};

	configure_query(c, 1, 1, 1);
	g_query_formats = k_fmts_prio;
	g_query_format_count =
		(EGLint)(sizeof(k_fmts_prio) / sizeof(k_fmts_prio[0]));
	g_mods = k_mods_std;
	g_mods_ext_only = k_ext_std;
	g_mod_count = (EGLint)(sizeof(k_mods_std) / sizeof(k_mods_std[0]));

	uint32_t exp_f[18];
	uint64_t exp_m[18];
	for (int i = 0; i < 6; i++) {
		for (int j = 0; j < 3; j++) {
			exp_f[i * 3 + j] = k_expected_fourccs[i];
			exp_m[i * 3 + j] = k_expected_mods[j];
		}
	}

	int32_t got = vein_gles_query_dmabuf_formats(ctx, out_f, out_m, 64u);
	check_pairs("priority/dedup/ext_only", got, out_f, out_m, 18, exp_f, exp_m);
	CHECK(got >= 0);
	if (got > 0) {
		CHECK(pairs_are_unique(out_f, out_m, (uint32_t)got));
	}

	/* max_pairs truncation must not write past the cap. */
	uint32_t small_f[8];
	uint64_t small_m[8];
	for (int i = 0; i < 8; i++) {
		small_f[i] = 0xAAAAAAAAu;
		small_m[i] = 0xAAAAAAAAAAAAAAAAULL;
	}
	got = vein_gles_query_dmabuf_formats(ctx, small_f, small_m, 4u);
	check_pairs("max_pairs=4", got, small_f, small_m, 4, exp_f, exp_m);
	CHECK(small_f[4] == 0xAAAAAAAAu);
	CHECK(small_m[4] == 0xAAAAAAAAAAAAAAAAULL);

	for (int i = 0; i < 8; i++) {
		small_f[i] = 0xBBBBBBBBu;
		small_m[i] = 0xBBBBBBBBBBBBBBBBULL;
	}
	got = vein_gles_query_dmabuf_formats(ctx, small_f, small_m, 1u);
	check_pairs("max_pairs=1", got, small_f, small_m, 1, exp_f, exp_m);
	CHECK(small_f[1] == 0xBBBBBBBBu);
	CHECK(small_m[1] == 0xBBBBBBBBBBBBBBBBULL);

	CHECK(vein_gles_query_dmabuf_formats(ctx, small_f, small_m, 0u) == 0);
	CHECK(vein_gles_query_dmabuf_formats(0u, out_f, out_m, 64u) == 0);
	CHECK(vein_gles_query_dmabuf_formats(mk_h(0xDEADu, 0u), out_f, out_m,
			  64u) == 0);
	CHECK(vein_gles_query_dmabuf_formats(ctx, NULL, out_m, 16u) == 0);
	CHECK(vein_gles_query_dmabuf_formats(ctx, out_f, NULL, 16u) == 0);

	/* Single format with duplicated LINEAR mods still emits unique pairs. */
	static const EGLint k_fmt_one[] = { DRM_FORMAT_XRGB8888 };
	configure_query(c, 1, 1, 1);
	g_query_formats = k_fmt_one;
	g_query_format_count = 1;
	g_mods = k_mods_std;
	g_mods_ext_only = k_ext_std;
	g_mod_count = 5;
	got = vein_gles_query_dmabuf_formats(ctx, out_f, out_m, 16u);
	check_pairs("single format dedup", got, out_f, out_m, 3,
		(const uint32_t[]){ DRM_FORMAT_XRGB8888, DRM_FORMAT_XRGB8888,
			DRM_FORMAT_XRGB8888 },
		k_expected_mods);

	/* All modifiers external-only => no pairs emitted => hardcoded RGB fallback. */
	static const EGLuint64KHR k_mods_extonly[2] = {
		(EGLuint64KHR)DRM_FORMAT_MOD_LINEAR,
		0x10ULL,
	};
	static const EGLBoolean k_ext_all[2] = { EGL_TRUE, EGL_TRUE };
	static const EGLint k_fmt_nv12[] = { DRM_FORMAT_NV12 };
	static const uint32_t k_fb_f[2] = { DRM_FORMAT_XRGB8888,
		DRM_FORMAT_ARGB8888 };
	static const uint64_t k_fb_m[2] = { DRM_FORMAT_MOD_LINEAR,
		DRM_FORMAT_MOD_LINEAR };
	configure_query(c, 1, 1, 1);
	g_query_formats = k_fmt_nv12;
	g_query_format_count = 1;
	g_mods = k_mods_extonly;
	g_mods_ext_only = k_ext_all;
	g_mod_count = 2;
	got = vein_gles_query_dmabuf_formats(ctx, out_f, out_m, 16u);
	check_pairs("external_only fallback", got, out_f, out_m, 2, k_fb_f, k_fb_m);

	/* LINEAR external-only is skipped while non-external tiled mods are kept. */
	static const EGLuint64KHR k_mods_lin_ext[3] = {
		(EGLuint64KHR)DRM_FORMAT_MOD_LINEAR,
		0x10ULL,
		0x20ULL,
	};
	static const EGLBoolean k_ext_lin[3] = { EGL_TRUE, EGL_FALSE, EGL_FALSE };
	static const uint32_t k_lin_f[2] = { DRM_FORMAT_XRGB8888,
		DRM_FORMAT_XRGB8888 };
	static const uint64_t k_lin_m[2] = { 0x10ULL, 0x20ULL };
	configure_query(c, 1, 1, 1);
	g_query_formats = k_fmt_one;
	g_query_format_count = 1;
	g_mods = k_mods_lin_ext;
	g_mods_ext_only = k_ext_lin;
	g_mod_count = 3;
	got = vein_gles_query_dmabuf_formats(ctx, out_f, out_m, 16u);
	check_pairs("linear external-only skipped", got, out_f, out_m, 2, k_lin_f,
		k_lin_m);

	/* Modifier query failures fall back to LINEAR per format, or to hardcoded RGB. */
	static const EGLint k_fmts_two[] = { DRM_FORMAT_XRGB8888, DRM_FORMAT_NV12 };
	static const uint32_t k_lin_per_fmt_f[2] = { DRM_FORMAT_XRGB8888,
		DRM_FORMAT_NV12 };
	static const uint64_t k_lin_per_fmt_m[2] = {
		DRM_FORMAT_MOD_LINEAR,
		DRM_FORMAT_MOD_LINEAR,
	};

	configure_query(c, 1, 1, 0); /* no eglQueryDmaBufModifiersEXT proc */
	g_query_formats = k_fmts_two;
	g_query_format_count = 2;
	got = vein_gles_query_dmabuf_formats(ctx, out_f, out_m, 16u);
	check_pairs("no modifiers proc", got, out_f, out_m, 2, k_lin_per_fmt_f,
		k_lin_per_fmt_m);

	configure_query(c, 1, 1, 1);
	g_query_formats = k_fmts_two;
	g_query_format_count = 2;
	g_mod_count_fail = 1;
	got = vein_gles_query_dmabuf_formats(ctx, out_f, out_m, 16u);
	check_pairs("modifier count query fails", got, out_f, out_m, 2,
		k_lin_per_fmt_f, k_lin_per_fmt_m);

	configure_query(c, 1, 1, 1);
	g_query_formats = k_fmts_two;
	g_query_format_count = 2;
	g_mod_zero_count = 1;
	got = vein_gles_query_dmabuf_formats(ctx, out_f, out_m, 16u);
	check_pairs("modifier count zero", got, out_f, out_m, 2, k_lin_per_fmt_f,
		k_lin_per_fmt_m);

	configure_query(c, 1, 1, 1);
	g_query_formats = k_fmts_two;
	g_query_format_count = 2;
	g_mods = k_mods_std;
	g_mods_ext_only = k_ext_std;
	g_mod_count = 5;
	g_mod_second_fail = 1;
	got = vein_gles_query_dmabuf_formats(ctx, out_f, out_m, 16u);
	check_pairs("modifier second query fails", got, out_f, out_m, 2, k_fb_f,
		k_fb_m);

	/* Format query failures / absence => hardcoded RGB fallback. */
	configure_query(c, 1, 1, 1);
	g_query_formats_fail = 1;
	got = vein_gles_query_dmabuf_formats(ctx, out_f, out_m, 16u);
	check_pairs("format count query fails", got, out_f, out_m, 2, k_fb_f,
		k_fb_m);

	configure_query(c, 1, 1, 1);
	g_query_format_count = 0;
	got = vein_gles_query_dmabuf_formats(ctx, out_f, out_m, 16u);
	check_pairs("format count zero", got, out_f, out_m, 2, k_fb_f, k_fb_m);

	configure_query(c, 1, 1, 1);
	g_query_formats = k_fmt_one;
	g_query_format_count = 1;
	g_query_formats_second_fail = 1;
	got = vein_gles_query_dmabuf_formats(ctx, out_f, out_m, 16u);
	check_pairs("format second query fails", got, out_f, out_m, 2, k_fb_f,
		k_fb_m);

	configure_query(c, 1, 0, 1); /* no eglQueryDmaBufFormatsEXT proc */
	got = vein_gles_query_dmabuf_formats(ctx, out_f, out_m, 16u);
	check_pairs("no formats proc", got, out_f, out_m, 2, k_fb_f, k_fb_m);

	configure_query(c, 0, 1, 1); /* modifiers extension unavailable */
	got = vein_gles_query_dmabuf_formats(ctx, out_f, out_m, 16u);
	check_pairs("no modifiers ext", got, out_f, out_m, 2, k_fb_f, k_fb_m);

	/* Fallback respects max_pairs. */
	configure_query(c, 0, 0, 0);
	got = vein_gles_query_dmabuf_formats(ctx, out_f, out_m, 1u);
	check_pairs("fallback max_pairs=1", got, out_f, out_m, 1, k_fb_f, k_fb_m);

	/* Per-format modifier lists: one format has no modifiers -> LINEAR fallback. */
	configure_query(c, 1, 1, 1);
	static const EGLuint64KHR k_mods_mixed[2] = {
		(EGLuint64KHR)DRM_FORMAT_MOD_LINEAR,
		0x7ULL,
	};
	g_query_formats = k_fmts_two;
	g_query_format_count = 2;
	g_mods = k_mods_mixed;
	g_mods_ext_only = NULL;
	g_mod_count = 2;
	g_mods_only_for_format = DRM_FORMAT_NV12;
	static const uint32_t k_mixed_f[3] = {
		DRM_FORMAT_XRGB8888,
		DRM_FORMAT_NV12,
		DRM_FORMAT_NV12,
	};
	static const uint64_t k_mixed_m[3] = {
		DRM_FORMAT_MOD_LINEAR,
		DRM_FORMAT_MOD_LINEAR,
		0x7ULL,
	};
	got = vein_gles_query_dmabuf_formats(ctx, out_f, out_m, 16u);
	check_pairs("mixed per-format mods", got, out_f, out_m, 3, k_mixed_f,
		k_mixed_m);

	reset_query_state();
}

/* ---------------- lifecycle & stale-generation tests ---------------- */

static void test_ctx_lifecycle_and_stale_handles(void)
{
	static const uint8_t pixels[4 * 4 * 4] = { 0x11, 0x22, 0x33, 0x44 };
	uint8_t readback[4 * 4 * 4];

	/* Invalid context/argument guards before any context exists. */
	CHECK(vein_gles_make_current(0u) == -1);
	CHECK(vein_gles_is_gles3(0u) == 0);
	CHECK(vein_gles_background_effects_available(0u) == 0);
	CHECK(vein_gles_create_fbo(0u, 16, 16, DRM_FORMAT_ARGB8888) == 0u);
	CHECK(vein_gles_create_scanout_fbo(0u, 16, 16, 0u, NULL, NULL, NULL) == 0u);
	CHECK(vein_gles_bind_fbo(0u, 0u, 16, 16) == -1);
	CHECK(vein_gles_draw_solid(0u, 0.0f, 0.0f, 1.0f, 1.0f, 1.0f, 1.0f, 1.0f,
			  1.0f, 0.0f, 0.0f, 0.0f, 0.0f, 1.0f, 10, 10) == -1);
	CHECK(vein_gles_draw_texture(0u, 0u, 0.0f, 0.0f, 1.0f, 1.0f, 0.0f, 0.0f,
			  1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 0.0f, 1.0f, 0u, 0u, 10, 10) == -1);
	CHECK(vein_gles_blur_region(0u, 0u, 0.0f, 0.0f, 1.0f, 1.0f, 0.0f, 0.0f,
			  0.0f, 0.0f, 1.0f, 1.5f, 10, 10) == -1);
	CHECK(vein_gles_read_pixels(0u, 0u, 0, 0, 1, 1, readback,
			  sizeof(readback)) == -1);
	CHECK(vein_gles_export_dmabuf(0u, 0u, NULL, NULL, NULL, NULL) == -1);
	CHECK(
		vein_gles_upload_shm(0u, pixels, 4, 4, 16, DRM_FORMAT_ARGB8888) == 0u);
	CHECK(vein_gles_import_dmabuf(0u, NULL) == 0u);
	vein_gles_destroy_fbo(0u, 0u);
	vein_gles_destroy_texture(0u, 0u);
	vein_gles_finish(0u);
	vein_gles_clear(0u, 0.0f, 0.0f, 0.0f, 0.0f);
	vein_gles_set_scissor(0u, 0, 0, 1, 1, 1);
	vein_gles_disable_scissor(0u);
	vein_gles_destroy(0u);
	vein_gles_destroy(mk_h(1u, 0u));

	CHECK(vein_gles_create_gbm(-1) == 0u);
	CHECK(vein_gles_create_gbm(-100) == 0u);

	/* Missing client platform extensions reject context creation cleanly. */
	g_client_exts = "EGL_KHR_surfaceless_context";
	int gbm_calls = g_gbm_create_device_calls;
	CHECK(vein_gles_create_surfaceless() == 0u);
	CHECK(vein_gles_create_gbm(3) == 0u);
	CHECK(g_gbm_create_device_calls == gbm_calls);
	g_client_exts = NULL;
	CHECK(vein_gles_create_surfaceless() == 0u);
	CHECK(vein_gles_create_gbm(3) == 0u);
	CHECK(g_gbm_create_device_calls == gbm_calls);
	g_client_exts = k_client_exts_default;

	/* Missing eglGetPlatformDisplayEXT proc is also rejected. */
	g_fail_get_platform_proc = 1;
	CHECK(vein_gles_create_surfaceless() == 0u);
	CHECK(vein_gles_create_gbm(3) == 0u);
	g_fail_get_platform_proc = 0;

	/* eglGetPlatformDisplayEXT returning EGL_NO_DISPLAY. */
	g_platform_display_null = 1;
	CHECK(vein_gles_create_surfaceless() == 0u);
	gbm_calls = g_gbm_create_device_calls;
	int gbm_destroys = g_gbm_device_destroy_calls;
	CHECK(vein_gles_create_gbm(3) == 0u);
	CHECK(g_gbm_create_device_calls == gbm_calls + 1);
	CHECK(g_gbm_device_destroy_calls == gbm_destroys + 1);
	g_platform_display_null = 0;

	/* eglInitialize failure leaves no live context. */
	g_egl_init_fail = 1;
	CHECK(vein_gles_create_surfaceless() == 0u);
	g_egl_init_fail = 0;

	/* Create the primary surfaceless context. */
	uint64_t ctx1 = vein_gles_create_surfaceless();
	CHECK(ctx1 != 0u);
	CHECK((uint32_t)ctx1 == 1u); /* slot 0 encoded as idx+1 */
	uint32_t gen1 = (uint32_t)(ctx1 >> 32);
	CHECK(gen1 != 0u);
	CHECK(get_ctx(ctx1) != NULL);
	CHECK(get_ctx(0u) == NULL);
	CHECK(get_ctx(mk_h(gen1, 0u)) == &g_ctxs[0]);
	CHECK(get_ctx(mk_h(gen1 + 1u, 0u)) == NULL);
	CHECK(get_ctx(mk_h(gen1, MAX_GLES_CTXS - 1u)) == NULL);
	CHECK(get_ctx(mk_h(gen1, MAX_GLES_CTXS)) == NULL);
	CHECK(get_ctx(mk_h(gen1, 0xffffffffu)) == NULL);
	CHECK(vein_gles_is_gles3(ctx1) == 1);
	CHECK(vein_gles_background_effects_available(ctx1) == 1);
	CHECK(vein_gles_make_current(ctx1) == 0);

	GlesCtx *c = get_ctx(ctx1);
	CHECK(c != NULL);
	if (!c) {
		return;
	}
	CHECK(c->has_dmabuf_import == 1u);
	CHECK(c->has_dmabuf_modifiers == 1u);
	CHECK(c->has_dmabuf_export == 1u);
	CHECK(c->has_oes_external == 1u);
	CHECK(c->bg_effects_ok == 1u);

	/* Invalid FBO/upload/import arguments on a live context. */
	CHECK(vein_gles_create_fbo(ctx1, 0, 16, DRM_FORMAT_ARGB8888) == 0u);
	CHECK(vein_gles_create_fbo(ctx1, 16, 0, DRM_FORMAT_ARGB8888) == 0u);
	CHECK(vein_gles_create_fbo(ctx1, -4, 16, DRM_FORMAT_ARGB8888) == 0u);
	CHECK(vein_gles_create_fbo(ctx1, 16, -1, DRM_FORMAT_ARGB8888) == 0u);
	CHECK(
		vein_gles_upload_shm(ctx1, NULL, 4, 4, 16, DRM_FORMAT_ARGB8888) == 0u);
	CHECK(vein_gles_upload_shm(ctx1, pixels, 0, 4, 16, DRM_FORMAT_ARGB8888) ==
		0u);
	CHECK(vein_gles_upload_shm(ctx1, pixels, 4, 0, 16, DRM_FORMAT_ARGB8888) ==
		0u);
	CHECK(
		vein_gles_upload_shm(ctx1, pixels, 4, 4, 8, DRM_FORMAT_ARGB8888) == 0u);
	CHECK(vein_gles_upload_shm(ctx1, pixels, 4, 4, 16, DRM_FORMAT_NV12) == 0u);
	CHECK(vein_gles_import_dmabuf(ctx1, NULL) == 0u);

	VeinGlesDmabuf desc;
	memset(&desc, 0, sizeof(desc));
	desc.width = 4;
	desc.height = 4;
	desc.fourcc = DRM_FORMAT_ARGB8888;
	desc.num_planes = 0;
	CHECK(vein_gles_import_dmabuf(ctx1, &desc) == 0u);
	desc.num_planes = VEIN_GLES_MAX_PLANES + 1u;
	CHECK(vein_gles_import_dmabuf(ctx1, &desc) == 0u);
	desc.num_planes = 1;
	desc.width = 0;
	CHECK(vein_gles_import_dmabuf(ctx1, &desc) == 0u);
	desc.width = 4;
	desc.height = 0;
	CHECK(vein_gles_import_dmabuf(ctx1, &desc) == 0u);

	/* FBO allocation, destroy and slot reuse with a bumped generation. */
	uint64_t fbo1 = vein_gles_create_fbo(ctx1, 64, 32, DRM_FORMAT_ARGB8888);
	CHECK(fbo1 != 0u);
	CHECK((uint32_t)fbo1 == 1u);
	uint32_t fgen1 = (uint32_t)(fbo1 >> 32);
	CHECK(fgen1 != 0u);
	GlesFboSlot *fs = get_fbo(c, fbo1);
	CHECK(fs != NULL);
	if (fs) {
		CHECK(fs->width == 64);
		CHECK(fs->height == 32);
		CHECK(fs->fourcc == DRM_FORMAT_ARGB8888);
		CHECK(fs->fbo != 0u);
		CHECK(fs->tex != 0u);
	}
	CHECK(get_fbo(c, 0u) == NULL);
	CHECK(get_fbo(NULL, fbo1) == NULL);
	CHECK(get_fbo(c, mk_h(fgen1, MAX_GLES_FBOS)) == NULL);
	CHECK(get_fbo(c, mk_h(fgen1, 0xffffffffu)) == NULL);
	CHECK(vein_gles_bind_fbo(ctx1, fbo1, 64, 32) == 0);
	CHECK(vein_gles_bind_fbo(ctx1, 0u, 64, 32) == 0);

	vein_gles_destroy_fbo(ctx1, fbo1);
	CHECK(get_fbo(c, fbo1) == NULL);
	CHECK(vein_gles_bind_fbo(ctx1, fbo1, 64, 32) == -1);
	vein_gles_destroy_fbo(ctx1, fbo1); /* double destroy is a no-op */

	uint64_t fbo1b = vein_gles_create_fbo(ctx1, 64, 32, DRM_FORMAT_ARGB8888);
	CHECK(fbo1b != 0u);
	CHECK((uint32_t)fbo1b == 1u);
	CHECK(fbo1b != fbo1);
	CHECK((uint32_t)(fbo1b >> 32) == fgen1 + 1u);
	CHECK(get_fbo(c, fbo1) == NULL); /* stale generation rejected */
	CHECK(get_fbo(c, fbo1b) != NULL);
	CHECK(vein_gles_bind_fbo(ctx1, fbo1, 64, 32) == -1);
	CHECK(vein_gles_bind_fbo(ctx1, fbo1b, 64, 32) == 0);

	/* FBO-backed readback/blur/export guards and valid paths. */
	memset(readback, 0, sizeof(readback));
	CHECK(vein_gles_read_pixels(ctx1, fbo1, 0, 0, 4, 4, readback,
			  sizeof(readback)) == -1);
	CHECK(vein_gles_read_pixels(ctx1, fbo1b, 0, 0, 4, 4, readback,
			  sizeof(readback)) == 64);
	CHECK(vein_gles_read_pixels(ctx1, fbo1b, 0, 0, 4, 4, readback, 8u) == -1);
	CHECK(vein_gles_read_pixels(ctx1, fbo1b, 0, 0, 0, 4, readback,
			  sizeof(readback)) == -1);
	CHECK(vein_gles_read_pixels(ctx1, fbo1b, 0, 0, 4, -1, readback,
			  sizeof(readback)) == -1);
	CHECK(vein_gles_read_pixels(ctx1, fbo1b, 0, 0, 4, 4, NULL,
			  sizeof(readback)) == -1);

	CHECK(vein_gles_blur_region(ctx1, fbo1, 0.0f, 0.0f, 16.0f, 16.0f, 0.0f,
			  0.0f, 0.0f, 0.0f, 1.0f, 1.5f, 32, 32) == -1);
	CHECK(vein_gles_blur_region(ctx1, fbo1b, 0.0f, 0.0f, 16.0f, 16.0f, 0.0f,
			  0.0f, 0.0f, 0.0f, 1.0f, 1.5f, 32, 32) == 0);
	CHECK(vein_gles_blur_region(ctx1, fbo1b, 0.0f, 0.0f, 16.0f, 16.0f, 0.0f,
			  0.0f, 0.0f, 0.0f, 1.0f, 1.5f, 0, 32) == -1);
	CHECK(vein_gles_blur_region(ctx1, fbo1b, 0.0f, 0.0f, 16.0f, 16.0f, 0.0f,
			  0.0f, 0.0f, 0.0f, 1.0f, 1.5f, 32, -1) == -1);

	int32_t exp_fd = -1;
	uint32_t exp_stride = 0;
	uint32_t exp_fourcc = 0;
	uint64_t exp_mod = 0;
	int img_destroys = g_destroy_image_calls;
	CHECK(vein_gles_export_dmabuf(ctx1, fbo1, &exp_fd, &exp_stride, &exp_fourcc,
			  &exp_mod) == -1);
	CHECK(vein_gles_export_dmabuf(ctx1, fbo1b, &exp_fd, &exp_stride,
			  &exp_fourcc, &exp_mod) == 0);
	CHECK(exp_fd >= 0);
	CHECK(exp_stride == 256u);
	CHECK(exp_fourcc == DRM_FORMAT_ARGB8888);
	CHECK(exp_mod == DRM_FORMAT_MOD_LINEAR);
	if (exp_fd >= 0) {
		close(exp_fd);
	}
	CHECK(g_destroy_image_calls == img_destroys + 1);
	CHECK(vein_gles_export_dmabuf(ctx1, fbo1b, NULL, &exp_stride, &exp_fourcc,
			  &exp_mod) == -1);
	CHECK(vein_gles_export_dmabuf(ctx1, fbo1b, &exp_fd, NULL, &exp_fourcc,
			  &exp_mod) == -1);
	CHECK(vein_gles_export_dmabuf(ctx1, fbo1b, &exp_fd, &exp_stride, NULL,
			  &exp_mod) == -1);
	CHECK(vein_gles_export_dmabuf(ctx1, fbo1b, &exp_fd, &exp_stride,
			  &exp_fourcc, NULL) == -1);

	g_export_query_fail = 1;
	CHECK(vein_gles_export_dmabuf(ctx1, fbo1b, &exp_fd, &exp_stride,
			  &exp_fourcc, &exp_mod) == -1);
	g_export_query_fail = 0;
	g_export_query_num_planes = 0;
	CHECK(vein_gles_export_dmabuf(ctx1, fbo1b, &exp_fd, &exp_stride,
			  &exp_fourcc, &exp_mod) == -1);
	g_export_query_num_planes = 1;
	g_export_mesa_fail = 1;
	CHECK(vein_gles_export_dmabuf(ctx1, fbo1b, &exp_fd, &exp_stride,
			  &exp_fourcc, &exp_mod) == -1);
	g_export_mesa_fail = 0;

	/* Texture allocation, destroy and slot reuse with a bumped generation. */
	uint64_t tex1 =
		vein_gles_upload_shm(ctx1, pixels, 4, 4, 16, DRM_FORMAT_ARGB8888);
	CHECK(tex1 != 0u);
	CHECK((uint32_t)tex1 == 1u);
	uint32_t tgen1 = (uint32_t)(tex1 >> 32);
	CHECK(tgen1 != 0u);
	GlesTexSlot *ts = get_tex(c, tex1);
	CHECK(ts != NULL);
	if (ts) {
		CHECK(ts->tex != 0u);
		CHECK(ts->target == GL_TEXTURE_2D);
		CHECK(ts->width == 4);
		CHECK(ts->height == 4);
		CHECK(ts->fourcc == DRM_FORMAT_ARGB8888);
		CHECK(ts->is_external == 0u);
	}
	CHECK(get_tex(c, 0u) == NULL);
	CHECK(get_tex(NULL, tex1) == NULL);
	CHECK(get_tex(c, mk_h(tgen1, MAX_GLES_TEXS)) == NULL);
	CHECK(get_tex(c, mk_h(tgen1, 0xffffffffu)) == NULL);
	CHECK(vein_gles_draw_texture(ctx1, tex1, 0.0f, 0.0f, 4.0f, 4.0f, 0.0f, 0.0f,
			  4.0f, 4.0f, 0.0f, 0.0f, 0.0f, 0.0f, 1.0f, 0u, 0u, 16, 16) == 0);
	CHECK(vein_gles_draw_texture(ctx1, tex1, 0.0f, 0.0f, 4.0f, 4.0f, 0.0f, 0.0f,
			  4.0f, 4.0f, 0.0f, 0.0f, 0.0f, 0.0f, 1.0f, 0u, 0u, 0, 16) == -1);
	CHECK(vein_gles_draw_texture(ctx1, tex1, 0.0f, 0.0f, 4.0f, 4.0f, 0.0f, 0.0f,
			  4.0f, 4.0f, 0.0f, 0.0f, 0.0f, 0.0f, 1.0f, 0u, 0u, 16, -1) == -1);

	vein_gles_destroy_texture(ctx1, tex1);
	CHECK(get_tex(c, tex1) == NULL);
	CHECK(vein_gles_draw_texture(ctx1, tex1, 0.0f, 0.0f, 4.0f, 4.0f, 0.0f, 0.0f,
			  4.0f, 4.0f, 0.0f, 0.0f, 0.0f, 0.0f, 1.0f, 0u, 0u, 16, 16) == -1);
	vein_gles_destroy_texture(ctx1, tex1); /* double destroy is a no-op */

	uint64_t tex1b =
		vein_gles_upload_shm(ctx1, pixels, 4, 4, 16, DRM_FORMAT_ARGB8888);
	CHECK(tex1b != 0u);
	CHECK((uint32_t)tex1b == 1u);
	CHECK(tex1b != tex1);
	CHECK((uint32_t)(tex1b >> 32) == tgen1 + 1u);
	CHECK(get_tex(c, tex1) == NULL); /* stale generation rejected */
	CHECK(get_tex(c, tex1b) != NULL);
	CHECK(vein_gles_draw_texture(ctx1, tex1, 0.0f, 0.0f, 4.0f, 4.0f, 0.0f, 0.0f,
			  4.0f, 4.0f, 0.0f, 0.0f, 0.0f, 0.0f, 1.0f, 0u, 0u, 16, 16) == -1);
	CHECK(
		vein_gles_draw_texture(ctx1, tex1b, 0.0f, 0.0f, 4.0f, 4.0f, 0.0f, 0.0f,
			4.0f, 4.0f, 0.0f, 0.0f, 0.0f, 0.0f, 1.0f, 0u, 0u, 16, 16) == 0);

	/* Valid DMA-BUF import, including a 4-plane YCbCr descriptor. */
	memset(&desc, 0, sizeof(desc));
	desc.width = 8;
	desc.height = 8;
	desc.fourcc = DRM_FORMAT_NV12;
	desc.num_planes = 1;
	desc.fds[0] = 3;
	desc.offsets[0] = 0;
	desc.strides[0] = 8;
	desc.modifiers[0] = DRM_FORMAT_MOD_LINEAR;
	desc.flags = VEIN_GLES_DMABUF_FLAG_HAS_YCBCR |
		(1u << VEIN_GLES_DMABUF_MATRIX_SHIFT) |
		(2u << VEIN_GLES_DMABUF_RANGE_SHIFT) |
		(2u << VEIN_GLES_DMABUF_SITING_SHIFT);
	uint64_t tex_ext = vein_gles_import_dmabuf(ctx1, &desc);
	CHECK(tex_ext != 0u);
	GlesTexSlot *es = get_tex(c, tex_ext);
	CHECK(es != NULL);
	if (es) {
		CHECK(es->is_external == 1u);
		CHECK(es->target == GL_TEXTURE_EXTERNAL_OES);
		CHECK(es->fourcc == DRM_FORMAT_NV12);
		CHECK(es->width == 8);
		CHECK(es->height == 8);
	}
	CHECK(g_egl_target_texture_calls >= 1);
	vein_gles_destroy_texture(ctx1, tex_ext);

	memset(&desc, 0, sizeof(desc));
	desc.width = 16;
	desc.height = 16;
	desc.fourcc = DRM_FORMAT_YUV420;
	desc.num_planes = VEIN_GLES_MAX_PLANES;
	for (uint32_t p = 0; p < VEIN_GLES_MAX_PLANES; p++) {
		desc.fds[p] = 4 + (int32_t)p;
		desc.offsets[p] = p * 64u;
		desc.strides[p] = 16u;
		desc.modifiers[p] = DRM_FORMAT_MOD_LINEAR;
	}
	uint64_t tex_4p = vein_gles_import_dmabuf(ctx1, &desc);
	CHECK(tex_4p != 0u);
	vein_gles_destroy_texture(ctx1, tex_4p);

	/* Destroy the context; every live handle becomes stale. */
	vein_gles_destroy(ctx1);
	CHECK(get_ctx(ctx1) == NULL);
	CHECK(vein_gles_make_current(ctx1) == -1);
	CHECK(vein_gles_is_gles3(ctx1) == 0);
	CHECK(vein_gles_background_effects_available(ctx1) == 0);
	CHECK(vein_gles_create_fbo(ctx1, 16, 16, DRM_FORMAT_ARGB8888) == 0u);
	vein_gles_destroy(ctx1); /* double destroy is a no-op */

	/* Reuse the slot; old context handle must be rejected. */
	uint64_t ctx2 = vein_gles_create_surfaceless();
	CHECK(ctx2 != 0u);
	CHECK((uint32_t)ctx2 == 1u);
	CHECK(ctx2 != ctx1);
	CHECK((uint32_t)(ctx2 >> 32) == gen1 + 1u);
	CHECK(get_ctx(ctx1) == NULL);
	CHECK(get_ctx(ctx2) != NULL);
	CHECK(vein_gles_is_gles3(ctx1) == 0);
	CHECK(vein_gles_is_gles3(ctx2) == 1);
	vein_gles_destroy(ctx2);
	CHECK(get_ctx(ctx2) == NULL);
}

/* ---------------- GBM context + scanout FBO tests ---------------- */

static void test_gbm_scanout_and_guards(void)
{
	/* gbm_create_device failure. */
	g_gbm_create_device_fail = 1;
	CHECK(vein_gles_create_gbm(7) == 0u);
	g_gbm_create_device_fail = 0;

	/* Missing display path tears down the gbm device. */
	int destroys_before = g_gbm_device_destroy_calls;
	g_platform_display_null = 1;
	CHECK(vein_gles_create_gbm(7) == 0u);
	CHECK(g_gbm_device_destroy_calls == destroys_before + 1);
	g_platform_display_null = 0;

	uint64_t gctx = vein_gles_create_gbm(7);
	CHECK(gctx != 0u);
	GlesCtx *gc = get_ctx(gctx);
	CHECK(gc != NULL);
	if (!gc) {
		return;
	}
	CHECK(gc->gbm != NULL);

	int32_t fd = -1;
	uint32_t stride = 0;
	uint64_t modifier = 0;

	/* Invalid arguments. */
	CHECK(vein_gles_create_scanout_fbo(gctx, 0, 16, 0u, &fd, &stride,
			  &modifier) == 0u);
	CHECK(vein_gles_create_scanout_fbo(gctx, 16, 0, 0u, &fd, &stride,
			  &modifier) == 0u);
	CHECK(vein_gles_create_scanout_fbo(gctx, -2, 16, 0u, &fd, &stride,
			  &modifier) == 0u);
	CHECK(vein_gles_create_scanout_fbo(gctx, 16, 16, 0u, NULL, &stride,
			  &modifier) == 0u);
	CHECK(vein_gles_create_scanout_fbo(gctx, 16, 16, 0u, &fd, NULL,
			  &modifier) == 0u);
	CHECK(vein_gles_create_scanout_fbo(gctx, 16, 16, 0u, &fd, &stride, NULL) ==
		0u);

	/* BO allocation failure. */
	g_gbm_bo_create_fail = 1;
	CHECK(vein_gles_create_scanout_fbo(gctx, 16, 16, 0u, &fd, &stride,
			  &modifier) == 0u);
	g_gbm_bo_create_fail = 0;

	/* Invalid BO fd destroys the BO. */
	int bo_destroys = g_gbm_bo_destroy_calls;
	g_gbm_get_fd_fail = 1;
	CHECK(vein_gles_create_scanout_fbo(gctx, 16, 16, 0u, &fd, &stride,
			  &modifier) == 0u);
	CHECK(g_gbm_bo_destroy_calls == bo_destroys + 1);
	g_gbm_get_fd_fail = 0;

	/* EGLImage creation failure closes the fd and destroys the BO. */
	bo_destroys = g_gbm_bo_destroy_calls;
	g_create_image_fail = 1;
	CHECK(vein_gles_create_scanout_fbo(gctx, 16, 16, 0u, &fd, &stride,
			  &modifier) == 0u);
	CHECK(g_gbm_bo_destroy_calls == bo_destroys + 1);
	g_create_image_fail = 0;

	/* Success with fourcc 0 -> defaults to DRM_FORMAT_XRGB8888. */
	uint64_t sfbo =
		vein_gles_create_scanout_fbo(gctx, 16, 16, 0u, &fd, &stride, &modifier);
	CHECK(sfbo != 0u);
	CHECK(fd >= 0);
	CHECK(stride == 256u);
	CHECK(modifier == DRM_FORMAT_MOD_LINEAR);
	GlesFboSlot *fs = get_fbo(gc, sfbo);
	CHECK(fs != NULL);
	if (fs) {
		CHECK(fs->gbm_bo != NULL);
		CHECK(fs->width == 16);
		CHECK(fs->height == 16);
		CHECK(fs->fourcc == DRM_FORMAT_XRGB8888);
	}
	if (fd >= 0) {
		close(fd);
	}

	bo_destroys = g_gbm_bo_destroy_calls;
	vein_gles_destroy_fbo(gctx, sfbo);
	CHECK(g_gbm_bo_destroy_calls == bo_destroys + 1);
	CHECK(get_fbo(gc, sfbo) == NULL);

	int destroys = g_gbm_device_destroy_calls;
	vein_gles_destroy(gctx);
	CHECK(g_gbm_device_destroy_calls == destroys + 1);
	CHECK(get_ctx(gctx) == NULL);
	CHECK(g_gbm_device_destroy_calls == destroys_before + 2);
}

int main(void)
{
	g_client_exts = k_client_exts_default;
	g_display_exts = k_display_exts_default;

	test_ext_has_boundaries();
	test_ctx_lifecycle_and_stale_handles();

	/* Dedicated context for dmabuf format query subcases. */
	uint64_t qctx = vein_gles_create_surfaceless();
	CHECK(qctx != 0u);
	if (qctx != 0u) {
		test_dmabuf_format_queries(qctx);
		vein_gles_destroy(qctx);
	}

	test_gbm_scanout_and_guards();

	/* Sanity: all contexts were released. */
	for (uint32_t i = 0; i < MAX_GLES_CTXS; i++) {
		CHECK(g_ctxs[i].in_use == 0u);
	}

	if (g_failures != 0) {
		fprintf(stderr, "FAILED: %d/%d checks failed\n", g_failures, g_checks);
		return 1;
	}
	printf("OK: %d checks passed (GLES ext/handles/query/guards)\n", g_checks);
	return 0;
}
