#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#endif
#include "vein_vulkan.h"
#include "vein_vulkan_spv.h"

#include <drm_fourcc.h>
#include <fcntl.h>
#include <gbm.h>
#include <linux/dma-buf.h>
#include <math.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <sys/sysmacros.h>
#include <sys/types.h>
#include <unistd.h>
#include <vulkan/vulkan.h>

#define MAX_VK_CTXS    4u
#define MAX_VK_TARGETS 32u
#define MAX_VK_TEXS    1024u
#define MAX_VK_YCBCR   32u
#define VK_TARGET_FMT_COUNT 4u
#define VK_MAX_FRAME_DMABUFS 64u

typedef struct {
    VkFormat format;
    uint32_t swap_chroma;
    VkSamplerYcbcrModelConversion model;
    VkSamplerYcbcrRange range;
    VkChromaLocation siting_x;
    VkChromaLocation siting_y;
    VkFilter filter;
    VkSamplerYcbcrConversion conv;
    VkSampler sampler;
    VkDescriptorSetLayout dsl;
    VkPipelineLayout pl;
    VkPipeline pipe[VK_TARGET_FMT_COUNT];
    VkDescriptorSetLayout dsl_lut;
    VkPipelineLayout pl_lut;
    VkPipeline pipe_lut[VK_TARGET_FMT_COUNT];
    uint8_t in_use;
} VkYcbcrEntry;

typedef struct {
    VkImage image;
    VkDeviceMemory mem;
    VkImageView view;
    VkImage capture_image;
    VkDeviceMemory capture_mem;
    VkImageView capture_view;
    VkFramebuffer fb;
    struct gbm_bo *gbm_bo;
    int32_t dmabuf_fd;
    int32_t width;
    int32_t height;
    int32_t cap_w;
    int32_t cap_h;
    VkFormat format;
    VkImageLayout current_layout;
    uint32_t fourcc;
    uint32_t gen;
    uint32_t last_frame_slot;
    uint8_t in_use;
    uint8_t pending_destroy;
    uint8_t fmt_idx;
    uint8_t is_scanout;
    uint8_t has_dmabuf_fd;
    uint8_t has_last_frame;
} VkTargetSlot;

typedef struct {
    VkImage image;
    VkDeviceMemory mem[VEIN_VK_MAX_PLANES];
    uint32_t mem_count;
    VkImageView view;
    VkDescriptorSet cached_ds;
    int32_t dmabuf_fd;
    uint32_t width;
    uint32_t height;
    uint32_t fourcc;
    VkFormat format;
    int32_t ycbcr_idx; // -1 for standard RGB
    uint32_t gen;
    uint8_t in_use;
    uint8_t pending_destroy;
    uint8_t is_dmabuf;
    uint8_t has_dmabuf_fd;
} VkTexSlot;

#define VK_FRAME_SLOTS 4u

typedef struct {
    VkInstance inst;
    VkPhysicalDevice phys;
    VkDevice dev;
    VkQueue queue;
    uint32_t queue_family;
    VkCommandPool cmd_pool;
    VkCommandBuffer cmd_buf;
    VkCommandBuffer oneshot_cmd;
    VkCommandBuffer saved_cmd_buf;
    VkFence oneshot_fence;
    VkCommandBuffer frame_cmds[VK_FRAME_SLOTS];
    VkCommandBuffer frame_acq_cmds[VK_FRAME_SLOTS];
    VkFence frame_fences[VK_FRAME_SLOTS];
    VkSemaphore frame_sync_sems[VK_FRAME_SLOTS];
    VkSemaphore frame_wait_sems[VK_FRAME_SLOTS][VK_MAX_FRAME_DMABUFS];
    uint32_t frame_dmabuf_idxs[VK_FRAME_SLOTS][VK_MAX_FRAME_DMABUFS];
    uint32_t frame_dmabuf_count[VK_FRAME_SLOTS];
    VkDescriptorPool frame_desc_pools[VK_FRAME_SLOTS];
    uint8_t frame_desc_dirty[VK_FRAME_SLOTS];
    uint8_t frame_pending[VK_FRAME_SLOTS];
    uint32_t frame_cursor;
    uint32_t active_frame_slot;
    VkDescriptorPool desc_pool;
    VkDescriptorPool tex_desc_pool;
    VkPhysicalDeviceMemoryProperties mem_props;
    char dev_name[VK_MAX_PHYSICAL_DEVICE_NAME_SIZE];

    uint8_t has_dmabuf_import;
    uint8_t has_drm_modifier;
    uint8_t has_ycbcr;
    uint8_t has_ext_sem;
    uint8_t in_frame;
    uint8_t in_use;
    uint32_t gen;

    PFN_vkGetMemoryFdPropertiesKHR p_vkGetMemoryFdPropertiesKHR;
    PFN_vkImportSemaphoreFdKHR     p_vkImportSemaphoreFdKHR;
    PFN_vkGetSemaphoreFdKHR        p_vkGetSemaphoreFdKHR;

    VkRenderPass rp_clear[VK_TARGET_FMT_COUNT];
    VkRenderPass rp_load[VK_TARGET_FMT_COUNT];
    VkFormat rp_format;

    VkShaderModule sm_quad_vert;
    VkShaderModule sm_solid_frag;
    VkShaderModule sm_solid_lut_frag;
    VkShaderModule sm_tex_frag;
    VkShaderModule sm_tex_lut_frag;
    VkShaderModule sm_blur_frag;
    VkShaderModule sm_blur_lut_frag;

    VkSampler linear_sampler;

    VkDescriptorSetLayout dsl_solid;
    VkDescriptorSetLayout dsl_solid_lut;
    VkDescriptorSetLayout dsl_tex;
    VkDescriptorSetLayout dsl_tex_lut;

    VkPipelineLayout pl_solid;
    VkPipelineLayout pl_solid_lut;
    VkPipelineLayout pl_tex;
    VkPipelineLayout pl_tex_lut;

    VkPipeline pipe_solid[VK_TARGET_FMT_COUNT];
    VkPipeline pipe_solid_lut[VK_TARGET_FMT_COUNT];
    VkPipeline pipe_tex[VK_TARGET_FMT_COUNT];
    VkPipeline pipe_tex_lut[VK_TARGET_FMT_COUNT];
    VkPipeline pipe_blur[VK_TARGET_FMT_COUNT];
    VkPipeline pipe_blur_lut[VK_TARGET_FMT_COUNT];

    struct gbm_device *gbm;
    int32_t gbm_drm_fd;
    int32_t gbm_owned_fd;
    uint64_t gbm_drm_rdev;

    // Optional 3D color LUT
    VkImage lut_image;
    VkDeviceMemory lut_mem;
    VkImageView lut_view;
    uint32_t lut_size;
    uint8_t has_lut;

    uint64_t active_target;
    uint8_t active_fmt_idx;

    VkYcbcrEntry ycbcr_cache[MAX_VK_YCBCR];
    VkTargetSlot targets[MAX_VK_TARGETS];
    VkTexSlot    texs[MAX_VK_TEXS];
    VkBuffer     rb_buf;
    VkDeviceMemory rb_mem;
    void        *rb_mapped;
    VkDeviceSize rb_cap;
    int          rb_coherent;
    VkBuffer     up_buf;
    VkDeviceMemory up_mem;
    void        *up_mapped;
    VkDeviceSize up_cap;
} VkCtx;

static VkCtx g_vk_ctxs[MAX_VK_CTXS];

static uint64_t vk_mk_h(uint32_t gen, uint32_t idx) {
    return ((uint64_t)gen << 32) | (uint64_t)(idx + 1u);
}

static VkCtx *get_vk(uint64_t h) {
    if (h == 0u) return NULL;
    uint32_t idx = (uint32_t)(h & 0xFFFFFFFFu);
    uint32_t gen = (uint32_t)(h >> 32);
    if (idx == 0u || idx > MAX_VK_CTXS) return NULL;
    VkCtx *c = &g_vk_ctxs[idx - 1u];
    if (!c->in_use || c->gen != gen) return NULL;
    return c;
}

static VkTargetSlot *get_target(VkCtx *c, uint64_t h) {
    if (!c || h == 0u) return NULL;
    uint32_t idx = (uint32_t)(h & 0xFFFFFFFFu);
    uint32_t gen = (uint32_t)(h >> 32);
    if (idx == 0u || idx > MAX_VK_TARGETS) return NULL;
    VkTargetSlot *t = &c->targets[idx - 1u];
    if (!t->in_use || t->gen != gen) return NULL;
    return t;
}

static VkTexSlot *get_tex(VkCtx *c, uint64_t h) {
    if (!c || h == 0u) return NULL;
    uint32_t idx = (uint32_t)(h & 0xFFFFFFFFu);
    uint32_t gen = (uint32_t)(h >> 32);
    if (idx == 0u || idx > MAX_VK_TEXS) return NULL;
    VkTexSlot *t = &c->texs[idx - 1u];
    if (!t->in_use || t->gen != gen) return NULL;
    return t;
}

static uint32_t find_mem_type(const VkCtx *c, uint32_t type_bits, VkMemoryPropertyFlags req) {
    for (uint32_t i = 0; i < c->mem_props.memoryTypeCount; i++) {
        if ((type_bits & (1u << i)) &&
            (c->mem_props.memoryTypes[i].propertyFlags & req) == req) {
            return i;
        }
    }
    return UINT32_MAX;
}

static int has_dev_ext(const VkExtensionProperties *props, uint32_t count, const char *name) {
    for (uint32_t i = 0; i < count; i++) {
        if (strcmp(props[i].extensionName, name) == 0) return 1;
    }
    return 0;
}

static VkFormat fourcc_to_vk(uint32_t fourcc) {
    switch (fourcc) {
        case DRM_FORMAT_ARGB8888:
        case DRM_FORMAT_XRGB8888:
            return VK_FORMAT_B8G8R8A8_UNORM;
        case DRM_FORMAT_ABGR8888:
        case DRM_FORMAT_XBGR8888:
            return VK_FORMAT_R8G8B8A8_UNORM;
        case DRM_FORMAT_ABGR2101010:
        case DRM_FORMAT_XBGR2101010:
            return VK_FORMAT_A2B10G10R10_UNORM_PACK32;
        case DRM_FORMAT_ARGB2101010:
        case DRM_FORMAT_XRGB2101010:
            return VK_FORMAT_A2R10G10B10_UNORM_PACK32;
        case DRM_FORMAT_ABGR16161616F:
        case DRM_FORMAT_XBGR16161616F:
            return VK_FORMAT_R16G16B16A16_SFLOAT;
        case DRM_FORMAT_RGB565:
            return VK_FORMAT_R5G6B5_UNORM_PACK16;
        case DRM_FORMAT_R8:
            return VK_FORMAT_R8_UNORM;
        case DRM_FORMAT_GR88:
            return VK_FORMAT_R8G8_UNORM;
        case DRM_FORMAT_NV12:
        case DRM_FORMAT_NV21:
            return VK_FORMAT_G8_B8R8_2PLANE_420_UNORM;
        case DRM_FORMAT_NV16:
            return VK_FORMAT_G8_B8R8_2PLANE_422_UNORM;
        case DRM_FORMAT_YUV420:
        case DRM_FORMAT_YVU420:
            return VK_FORMAT_G8_B8_R8_3PLANE_420_UNORM;
        case DRM_FORMAT_YUV422:
            return VK_FORMAT_G8_B8_R8_3PLANE_422_UNORM;
        case DRM_FORMAT_YUV444:
            return VK_FORMAT_G8_B8_R8_3PLANE_444_UNORM;
        case DRM_FORMAT_P010:
            return VK_FORMAT_G10X6_B10X6R10X6_2PLANE_420_UNORM_3PACK16;
        case DRM_FORMAT_P016:
            return VK_FORMAT_G16_B16R16_2PLANE_420_UNORM;
        default:
            return VK_FORMAT_UNDEFINED;
    }
}

static int fourcc_is_yuv(uint32_t fourcc) {
    return fourcc == DRM_FORMAT_NV12 || fourcc == DRM_FORMAT_NV21 ||
           fourcc == DRM_FORMAT_NV16 || fourcc == DRM_FORMAT_YUV420 ||
           fourcc == DRM_FORMAT_YVU420 || fourcc == DRM_FORMAT_YUV422 ||
           fourcc == DRM_FORMAT_YUV444 || fourcc == DRM_FORMAT_P010 ||
           fourcc == DRM_FORMAT_P016;
}

static uint32_t fourcc_swaps_chroma(uint32_t fourcc) {
    return (fourcc == DRM_FORMAT_NV21 || fourcc == DRM_FORMAT_YVU420) ? 1u : 0u;
}

static VkSamplerYcbcrModelConversion resolve_ycbcr_model(uint32_t code, uint32_t height) {
    switch (code) {
        case VEIN_YCBCR_MATRIX_BT709:  return VK_SAMPLER_YCBCR_MODEL_CONVERSION_YCBCR_709;
        case VEIN_YCBCR_MATRIX_BT601:  return VK_SAMPLER_YCBCR_MODEL_CONVERSION_YCBCR_601;
        case VEIN_YCBCR_MATRIX_BT2020: return VK_SAMPLER_YCBCR_MODEL_CONVERSION_YCBCR_2020;
        default:
            return (height <= 576u)
                ? VK_SAMPLER_YCBCR_MODEL_CONVERSION_YCBCR_601
                : VK_SAMPLER_YCBCR_MODEL_CONVERSION_YCBCR_709;
    }
}

static VkSamplerYcbcrRange resolve_ycbcr_range(uint32_t code) {
    return (code == VEIN_YCBCR_RANGE_FULL)
        ? VK_SAMPLER_YCBCR_RANGE_ITU_FULL
        : VK_SAMPLER_YCBCR_RANGE_ITU_NARROW;
}

static void resolve_ycbcr_siting_xy(uint32_t code, VkChromaLocation *out_x, VkChromaLocation *out_y) {
    switch (code) {
        case VEIN_YCBCR_SITING_COSITED_COSITED:
            *out_x = VK_CHROMA_LOCATION_COSITED_EVEN;
            *out_y = VK_CHROMA_LOCATION_COSITED_EVEN;
            break;
        case VEIN_YCBCR_SITING_MIDPOINT_COSITED:
            *out_x = VK_CHROMA_LOCATION_MIDPOINT;
            *out_y = VK_CHROMA_LOCATION_COSITED_EVEN;
            break;
        case VEIN_YCBCR_SITING_COSITED_MIDPOINT:
            *out_x = VK_CHROMA_LOCATION_COSITED_EVEN;
            *out_y = VK_CHROMA_LOCATION_MIDPOINT;
            break;
        case VEIN_YCBCR_SITING_MIDPOINT_MIDPOINT:
            *out_x = VK_CHROMA_LOCATION_MIDPOINT;
            *out_y = VK_CHROMA_LOCATION_MIDPOINT;
            break;
        default:
            *out_x = VK_CHROMA_LOCATION_COSITED_EVEN;
            *out_y = VK_CHROMA_LOCATION_COSITED_EVEN;
            break;
    }
}

// IEEE 754 binary32 -> binary16 conversion for 3D R16G16B16A16_SFLOAT LUT upload.
static uint16_t f32_to_f16(float f) {
    uint32_t x;
    memcpy(&x, &f, sizeof(x));
    uint32_t sign = (x >> 16) & 0x8000u;
    int32_t exp = (int32_t)((x >> 23) & 0xFFu) - 127 + 15;
    uint32_t mant = x & 0x007FFFFFu;
    if (exp <= 0) {
        if (exp < -10) return (uint16_t)sign;
        mant |= 0x00800000u;
        uint32_t shift = (uint32_t)(14 - exp);
        return (uint16_t)(sign | (mant >> shift));
    } else if (exp >= 31) {
        return (uint16_t)(sign | 0x7C00u | (mant ? 0x0200u : 0u));
    }
    return (uint16_t)(sign | ((uint32_t)exp << 10) | (mant >> 13));
}

static VkShaderModule create_shader_module(VkDevice dev, const uint32_t *code, size_t bytes) {
    VkShaderModuleCreateInfo ci;
    memset(&ci, 0, sizeof(ci));
    ci.sType = VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO;
    ci.codeSize = bytes;
    ci.pCode = code;
    VkShaderModule sm = VK_NULL_HANDLE;
    if (vkCreateShaderModule(dev, &ci, NULL, &sm) != VK_SUCCESS) {
        return VK_NULL_HANDLE;
    }
    return sm;
}

static VkPipeline create_quad_pipeline_rp(VkCtx *c, VkPipelineLayout pl, VkShaderModule fs, VkRenderPass rp) {
    if (!rp) return VK_NULL_HANDLE;
    VkPipelineShaderStageCreateInfo stages[2];
    memset(stages, 0, sizeof(stages));
    stages[0].sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO;
    stages[0].stage = VK_SHADER_STAGE_VERTEX_BIT;
    stages[0].module = c->sm_quad_vert;
    stages[0].pName = "main";
    stages[1].sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO;
    stages[1].stage = VK_SHADER_STAGE_FRAGMENT_BIT;
    stages[1].module = fs;
    stages[1].pName = "main";

    VkPipelineVertexInputStateCreateInfo vi;
    memset(&vi, 0, sizeof(vi));
    vi.sType = VK_STRUCTURE_TYPE_PIPELINE_VERTEX_INPUT_STATE_CREATE_INFO;

    VkPipelineInputAssemblyStateCreateInfo ia;
    memset(&ia, 0, sizeof(ia));
    ia.sType = VK_STRUCTURE_TYPE_PIPELINE_INPUT_ASSEMBLY_STATE_CREATE_INFO;
    ia.topology = VK_PRIMITIVE_TOPOLOGY_TRIANGLE_STRIP;

    VkPipelineViewportStateCreateInfo vp;
    memset(&vp, 0, sizeof(vp));
    vp.sType = VK_STRUCTURE_TYPE_PIPELINE_VIEWPORT_STATE_CREATE_INFO;
    vp.viewportCount = 1;
    vp.scissorCount = 1;

    VkPipelineRasterizationStateCreateInfo rs;
    memset(&rs, 0, sizeof(rs));
    rs.sType = VK_STRUCTURE_TYPE_PIPELINE_RASTERIZATION_STATE_CREATE_INFO;
    rs.polygonMode = VK_POLYGON_MODE_FILL;
    rs.cullMode = VK_CULL_MODE_NONE;
    rs.frontFace = VK_FRONT_FACE_COUNTER_CLOCKWISE;
    rs.lineWidth = 1.0f;

    VkPipelineMultisampleStateCreateInfo ms;
    memset(&ms, 0, sizeof(ms));
    ms.sType = VK_STRUCTURE_TYPE_PIPELINE_MULTISAMPLE_STATE_CREATE_INFO;
    ms.rasterizationSamples = VK_SAMPLE_COUNT_1_BIT;

    VkPipelineColorBlendAttachmentState att;
    memset(&att, 0, sizeof(att));
    att.blendEnable = VK_TRUE;
    att.srcColorBlendFactor = VK_BLEND_FACTOR_ONE;
    att.dstColorBlendFactor = VK_BLEND_FACTOR_ONE_MINUS_SRC_ALPHA;
    att.colorBlendOp = VK_BLEND_OP_ADD;
    att.srcAlphaBlendFactor = VK_BLEND_FACTOR_ONE;
    att.dstAlphaBlendFactor = VK_BLEND_FACTOR_ONE_MINUS_SRC_ALPHA;
    att.alphaBlendOp = VK_BLEND_OP_ADD;
    att.colorWriteMask = VK_COLOR_COMPONENT_R_BIT | VK_COLOR_COMPONENT_G_BIT |
                         VK_COLOR_COMPONENT_B_BIT | VK_COLOR_COMPONENT_A_BIT;

    VkPipelineColorBlendStateCreateInfo cb;
    memset(&cb, 0, sizeof(cb));
    cb.sType = VK_STRUCTURE_TYPE_PIPELINE_COLOR_BLEND_STATE_CREATE_INFO;
    cb.attachmentCount = 1;
    cb.pAttachments = &att;

    const VkDynamicState dyn_states[2] = { VK_DYNAMIC_STATE_VIEWPORT, VK_DYNAMIC_STATE_SCISSOR };
    VkPipelineDynamicStateCreateInfo dyn;
    memset(&dyn, 0, sizeof(dyn));
    dyn.sType = VK_STRUCTURE_TYPE_PIPELINE_DYNAMIC_STATE_CREATE_INFO;
    dyn.dynamicStateCount = 2;
    dyn.pDynamicStates = dyn_states;

    VkGraphicsPipelineCreateInfo pci;
    memset(&pci, 0, sizeof(pci));
    pci.sType = VK_STRUCTURE_TYPE_GRAPHICS_PIPELINE_CREATE_INFO;
    pci.stageCount = 2;
    pci.pStages = stages;
    pci.pVertexInputState = &vi;
    pci.pInputAssemblyState = &ia;
    pci.pViewportState = &vp;
    pci.pRasterizationState = &rs;
    pci.pMultisampleState = &ms;
    pci.pColorBlendState = &cb;
    pci.pDynamicState = &dyn;
    pci.layout = pl;
    pci.renderPass = rp;
    pci.subpass = 0;

    VkPipeline pipe = VK_NULL_HANDLE;
    if (vkCreateGraphicsPipelines(c->dev, VK_NULL_HANDLE, 1, &pci, NULL, &pipe) != VK_SUCCESS) {
        return VK_NULL_HANDLE;
    }
    return pipe;
}

static VkPipeline create_quad_pipeline(VkCtx *c, VkPipelineLayout pl, VkShaderModule fs) {
    return create_quad_pipeline_rp(c, pl, fs, c->rp_clear[0]);
}

static VkRenderPass create_rp(VkDevice dev, VkFormat fmt, VkAttachmentLoadOp load_op, VkImageLayout init_layout) {
    VkAttachmentDescription att;
    memset(&att, 0, sizeof(att));
    att.format = fmt;
    att.samples = VK_SAMPLE_COUNT_1_BIT;
    att.loadOp = load_op;
    att.storeOp = VK_ATTACHMENT_STORE_OP_STORE;
    att.stencilLoadOp = VK_ATTACHMENT_LOAD_OP_DONT_CARE;
    att.stencilStoreOp = VK_ATTACHMENT_STORE_OP_DONT_CARE;
    att.initialLayout = init_layout;
    att.finalLayout = VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL;

    VkAttachmentReference ref;
    ref.attachment = 0;
    ref.layout = VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL;

    VkSubpassDescription sub;
    memset(&sub, 0, sizeof(sub));
    sub.pipelineBindPoint = VK_PIPELINE_BIND_POINT_GRAPHICS;
    sub.colorAttachmentCount = 1;
    sub.pColorAttachments = &ref;

    VkRenderPassCreateInfo rpci;
    memset(&rpci, 0, sizeof(rpci));
    rpci.sType = VK_STRUCTURE_TYPE_RENDER_PASS_CREATE_INFO;
    rpci.attachmentCount = 1;
    rpci.pAttachments = &att;
    rpci.subpassCount = 1;
    rpci.pSubpasses = &sub;

    VkRenderPass rp = VK_NULL_HANDLE;
    if (vkCreateRenderPass(dev, &rpci, NULL, &rp) != VK_SUCCESS) {
        return VK_NULL_HANDLE;
    }
    return rp;
}

static VkPipelineLayout create_pl(VkDevice dev, VkDescriptorSetLayout dsl) {
    VkPushConstantRange pcr;
    pcr.stageFlags = VK_SHADER_STAGE_VERTEX_BIT | VK_SHADER_STAGE_FRAGMENT_BIT;
    pcr.offset = 0;
    pcr.size = sizeof(VeinVkPush);

    VkPipelineLayoutCreateInfo ci;
    memset(&ci, 0, sizeof(ci));
    ci.sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO;
    ci.setLayoutCount = 1;
    ci.pSetLayouts = &dsl;
    ci.pushConstantRangeCount = 1;
    ci.pPushConstantRanges = &pcr;

    VkPipelineLayout pl = VK_NULL_HANDLE;
    if (vkCreatePipelineLayout(dev, &ci, NULL, &pl) != VK_SUCCESS) {
        return VK_NULL_HANDLE;
    }
    return pl;
}

static int vk_fmt_to_target_idx(VkFormat fmt) {
    switch (fmt) {
        case VK_FORMAT_R8G8B8A8_UNORM:           return 0;
        case VK_FORMAT_B8G8R8A8_UNORM:           return 1;
        case VK_FORMAT_A2B10G10R10_UNORM_PACK32: return 2;
        case VK_FORMAT_A2R10G10B10_UNORM_PACK32: return 3;
        default:                                 return -1;
    }
}

static int init_vk_pipelines(VkCtx *c) {
    static const VkFormat k_target_fmts[VK_TARGET_FMT_COUNT] = {
        VK_FORMAT_R8G8B8A8_UNORM,
        VK_FORMAT_B8G8R8A8_UNORM,
        VK_FORMAT_A2B10G10R10_UNORM_PACK32,
        VK_FORMAT_A2R10G10B10_UNORM_PACK32,
    };
    c->rp_format = k_target_fmts[0];
    c->rp_clear[0] = create_rp(c->dev, k_target_fmts[0], VK_ATTACHMENT_LOAD_OP_CLEAR, VK_IMAGE_LAYOUT_UNDEFINED);
    c->rp_load[0]  = create_rp(c->dev, k_target_fmts[0], VK_ATTACHMENT_LOAD_OP_LOAD, VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL);
    if (!c->rp_clear[0] || !c->rp_load[0]) return -1;

    const VkFormatFeatureFlags req_opt_feats =
        VK_FORMAT_FEATURE_COLOR_ATTACHMENT_BIT |
        VK_FORMAT_FEATURE_SAMPLED_IMAGE_BIT |
        VK_FORMAT_FEATURE_BLIT_SRC_BIT |
        VK_FORMAT_FEATURE_BLIT_DST_BIT;
    for (uint32_t fi = 1u; fi < VK_TARGET_FMT_COUNT; fi++) {
        VkFormatProperties fp;
        vkGetPhysicalDeviceFormatProperties(c->phys, k_target_fmts[fi], &fp);
        if ((fp.optimalTilingFeatures & req_opt_feats) != req_opt_feats) continue;
        c->rp_clear[fi] = create_rp(c->dev, k_target_fmts[fi], VK_ATTACHMENT_LOAD_OP_CLEAR, VK_IMAGE_LAYOUT_UNDEFINED);
        c->rp_load[fi]  = create_rp(c->dev, k_target_fmts[fi], VK_ATTACHMENT_LOAD_OP_LOAD, VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL);
        if (!c->rp_clear[fi] || !c->rp_load[fi]) {
            if (c->rp_clear[fi]) vkDestroyRenderPass(c->dev, c->rp_clear[fi], NULL);
            if (c->rp_load[fi]) vkDestroyRenderPass(c->dev, c->rp_load[fi], NULL);
            c->rp_clear[fi] = VK_NULL_HANDLE;
            c->rp_load[fi] = VK_NULL_HANDLE;
        }
    }

    c->sm_quad_vert      = create_shader_module(c->dev, vein_vk_spv_quad_vert, vein_vk_spv_quad_vert_bytes);
    c->sm_solid_frag     = create_shader_module(c->dev, vein_vk_spv_solid_frag, vein_vk_spv_solid_frag_bytes);
    c->sm_solid_lut_frag = create_shader_module(c->dev, vein_vk_spv_solid_lut_frag, vein_vk_spv_solid_lut_frag_bytes);
    c->sm_tex_frag       = create_shader_module(c->dev, vein_vk_spv_texture_frag, vein_vk_spv_texture_frag_bytes);
    c->sm_tex_lut_frag   = create_shader_module(c->dev, vein_vk_spv_texture_lut_frag, vein_vk_spv_texture_lut_frag_bytes);
    c->sm_blur_frag      = create_shader_module(c->dev, vein_vk_spv_blur_frag, vein_vk_spv_blur_frag_bytes);
    c->sm_blur_lut_frag  = create_shader_module(c->dev, vein_vk_spv_blur_lut_frag, vein_vk_spv_blur_lut_frag_bytes);
    if (!c->sm_quad_vert || !c->sm_solid_frag || !c->sm_tex_frag || !c->sm_blur_frag ||
        !c->sm_solid_lut_frag || !c->sm_tex_lut_frag || !c->sm_blur_lut_frag) return -1;

    VkSamplerCreateInfo sci;
    memset(&sci, 0, sizeof(sci));
    sci.sType = VK_STRUCTURE_TYPE_SAMPLER_CREATE_INFO;
    sci.magFilter = VK_FILTER_LINEAR;
    sci.minFilter = VK_FILTER_LINEAR;
    sci.mipmapMode = VK_SAMPLER_MIPMAP_MODE_NEAREST;
    sci.addressModeU = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE;
    sci.addressModeV = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE;
    sci.addressModeW = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE;
    sci.maxLod = 1.0f;
    if (vkCreateSampler(c->dev, &sci, NULL, &c->linear_sampler) != VK_SUCCESS) return -1;

    // Descriptor set layouts
    VkDescriptorSetLayoutCreateInfo dslci;
    memset(&dslci, 0, sizeof(dslci));
    dslci.sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO;
    if (vkCreateDescriptorSetLayout(c->dev, &dslci, NULL, &c->dsl_solid) != VK_SUCCESS) return -1;

    VkDescriptorSetLayoutBinding b_lut;
    memset(&b_lut, 0, sizeof(b_lut));
    b_lut.binding = 1;
    b_lut.descriptorType = VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER;
    b_lut.descriptorCount = 1;
    b_lut.stageFlags = VK_SHADER_STAGE_FRAGMENT_BIT;
    dslci.bindingCount = 1;
    dslci.pBindings = &b_lut;
    if (vkCreateDescriptorSetLayout(c->dev, &dslci, NULL, &c->dsl_solid_lut) != VK_SUCCESS) return -1;

    VkDescriptorSetLayoutBinding b_tex;
    memset(&b_tex, 0, sizeof(b_tex));
    b_tex.binding = 0;
    b_tex.descriptorType = VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER;
    b_tex.descriptorCount = 1;
    b_tex.stageFlags = VK_SHADER_STAGE_FRAGMENT_BIT;
    dslci.bindingCount = 1;
    dslci.pBindings = &b_tex;
    if (vkCreateDescriptorSetLayout(c->dev, &dslci, NULL, &c->dsl_tex) != VK_SUCCESS) return -1;

    VkDescriptorSetLayoutBinding b_both[2] = { b_tex, b_lut };
    dslci.bindingCount = 2;
    dslci.pBindings = b_both;
    if (vkCreateDescriptorSetLayout(c->dev, &dslci, NULL, &c->dsl_tex_lut) != VK_SUCCESS) return -1;

    c->pl_solid     = create_pl(c->dev, c->dsl_solid);
    c->pl_solid_lut = create_pl(c->dev, c->dsl_solid_lut);
    c->pl_tex       = create_pl(c->dev, c->dsl_tex);
    c->pl_tex_lut   = create_pl(c->dev, c->dsl_tex_lut);
    if (!c->pl_solid || !c->pl_solid_lut || !c->pl_tex || !c->pl_tex_lut) return -1;

    for (uint32_t fi = 0u; fi < VK_TARGET_FMT_COUNT; fi++) {
        if (!c->rp_clear[fi]) continue;
        c->pipe_solid[fi]     = create_quad_pipeline_rp(c, c->pl_solid, c->sm_solid_frag, c->rp_clear[fi]);
        c->pipe_solid_lut[fi] = create_quad_pipeline_rp(c, c->pl_solid_lut, c->sm_solid_lut_frag, c->rp_clear[fi]);
        c->pipe_tex[fi]       = create_quad_pipeline_rp(c, c->pl_tex, c->sm_tex_frag, c->rp_clear[fi]);
        c->pipe_tex_lut[fi]   = create_quad_pipeline_rp(c, c->pl_tex_lut, c->sm_tex_lut_frag, c->rp_clear[fi]);
        c->pipe_blur[fi]      = create_quad_pipeline_rp(c, c->pl_tex, c->sm_blur_frag, c->rp_clear[fi]);
        c->pipe_blur_lut[fi]  = create_quad_pipeline_rp(c, c->pl_tex_lut, c->sm_blur_lut_frag, c->rp_clear[fi]);
    }
    if (!c->pipe_solid[0] || !c->pipe_tex[0] || !c->pipe_blur[0]) return -1;

    return 0;
}

static int find_drm_modifier_props(
    VkCtx *c,
    VkFormat fmt,
    uint64_t modifier,
    VkDrmFormatModifierPropertiesEXT *out_props
) {
    if (!c->has_drm_modifier) return 0;

    VkDrmFormatModifierPropertiesListEXT mod_list;
    memset(&mod_list, 0, sizeof(mod_list));
    mod_list.sType = VK_STRUCTURE_TYPE_DRM_FORMAT_MODIFIER_PROPERTIES_LIST_EXT;

    VkFormatProperties2 fp2;
    memset(&fp2, 0, sizeof(fp2));
    fp2.sType = VK_STRUCTURE_TYPE_FORMAT_PROPERTIES_2;
    fp2.pNext = &mod_list;

    vkGetPhysicalDeviceFormatProperties2(c->phys, fmt, &fp2);
    if (mod_list.drmFormatModifierCount == 0u) return 0;

    VkDrmFormatModifierPropertiesEXT *props = (VkDrmFormatModifierPropertiesEXT *)calloc(
        mod_list.drmFormatModifierCount, sizeof(VkDrmFormatModifierPropertiesEXT)
    );
    if (!props) return 0;

    mod_list.pDrmFormatModifierProperties = props;
    vkGetPhysicalDeviceFormatProperties2(c->phys, fmt, &fp2);

    int found = 0;
    for (uint32_t m = 0; m < mod_list.drmFormatModifierCount; m++) {
        if (props[m].drmFormatModifier == modifier) {
            *out_props = props[m];
            found = 1;
            break;
        }
    }
    free(props);
    return found;
}

static int get_or_create_ycbcr_entry(
    VkCtx *c,
    VkFormat fmt,
    VkFormatFeatureFlags tiling_features,
    uint32_t swap_chroma,
    VkSamplerYcbcrModelConversion model,
    VkSamplerYcbcrRange range,
    VkChromaLocation siting_x,
    VkChromaLocation siting_y
) {
    if (!c->has_ycbcr) return -1;
    // For VK_IMAGE_TILING_DRM_FORMAT_MODIFIER_EXT images, supported features come from
    // VkDrmFormatModifierPropertiesEXT.drmFormatModifierTilingFeatures, not optimalTilingFeatures.
    VkFilter filter = (tiling_features & VK_FORMAT_FEATURE_SAMPLED_IMAGE_YCBCR_CONVERSION_LINEAR_FILTER_BIT)
        ? VK_FILTER_LINEAR
        : VK_FILTER_NEAREST;
    for (uint32_t i = 0; i < MAX_VK_YCBCR; i++) {
        VkYcbcrEntry *e = &c->ycbcr_cache[i];
        if (e->in_use && e->format == fmt && e->swap_chroma == swap_chroma &&
            e->model == model && e->range == range &&
            e->siting_x == siting_x && e->siting_y == siting_y &&
            e->filter == filter) {
            return (int)i;
        }
    }
    int slot = -1;
    for (uint32_t i = 0; i < MAX_VK_YCBCR; i++) {
        if (!c->ycbcr_cache[i].in_use) { slot = (int)i; break; }
    }
    if (slot < 0) return -1;

    VkSamplerYcbcrConversionCreateInfo yci;
    memset(&yci, 0, sizeof(yci));
    yci.sType = VK_STRUCTURE_TYPE_SAMPLER_YCBCR_CONVERSION_CREATE_INFO;
    yci.format = fmt;
    yci.ycbcrModel = model;
    yci.ycbcrRange = range;
    if (swap_chroma) {
        yci.components.r = VK_COMPONENT_SWIZZLE_B;
        yci.components.g = VK_COMPONENT_SWIZZLE_IDENTITY;
        yci.components.b = VK_COMPONENT_SWIZZLE_R;
        yci.components.a = VK_COMPONENT_SWIZZLE_IDENTITY;
    }
    yci.xChromaOffset = siting_x;
    yci.yChromaOffset = siting_y;
    yci.chromaFilter = filter;
    yci.forceExplicitReconstruction = VK_FALSE;

    VkYcbcrEntry *e = &c->ycbcr_cache[slot];
    memset(e, 0, sizeof(*e));
    if (vkCreateSamplerYcbcrConversion(c->dev, &yci, NULL, &e->conv) != VK_SUCCESS) {
        return -1;
    }

    VkSamplerYcbcrConversionInfo conv_info;
    memset(&conv_info, 0, sizeof(conv_info));
    conv_info.sType = VK_STRUCTURE_TYPE_SAMPLER_YCBCR_CONVERSION_INFO;
    conv_info.conversion = e->conv;

    VkSamplerCreateInfo sci;
    memset(&sci, 0, sizeof(sci));
    sci.sType = VK_STRUCTURE_TYPE_SAMPLER_CREATE_INFO;
    sci.pNext = &conv_info;
    sci.magFilter = filter;
    sci.minFilter = filter;
    sci.mipmapMode = VK_SAMPLER_MIPMAP_MODE_NEAREST;
    sci.addressModeU = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE;
    sci.addressModeV = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE;
    sci.addressModeW = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE;
    if (vkCreateSampler(c->dev, &sci, NULL, &e->sampler) != VK_SUCCESS) {
        vkDestroySamplerYcbcrConversion(c->dev, e->conv, NULL);
        return -1;
    }

    VkDescriptorSetLayoutBinding b;
    memset(&b, 0, sizeof(b));
    b.binding = 0;
    b.descriptorType = VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER;
    b.descriptorCount = 1;
    b.stageFlags = VK_SHADER_STAGE_FRAGMENT_BIT;
    b.pImmutableSamplers = &e->sampler;

    VkDescriptorSetLayoutCreateInfo dslci;
    memset(&dslci, 0, sizeof(dslci));
    dslci.sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO;
    dslci.bindingCount = 1;
    dslci.pBindings = &b;
    if (vkCreateDescriptorSetLayout(c->dev, &dslci, NULL, &e->dsl) != VK_SUCCESS) {
        vkDestroySampler(c->dev, e->sampler, NULL);
        vkDestroySamplerYcbcrConversion(c->dev, e->conv, NULL);
        return -1;
    }

    e->pl = create_pl(c->dev, e->dsl);
    for (uint32_t fi = 0u; fi < VK_TARGET_FMT_COUNT; fi++) {
        e->pipe[fi] = (e->pl && c->rp_clear[fi]) ? create_quad_pipeline_rp(c, e->pl, c->sm_tex_frag, c->rp_clear[fi]) : VK_NULL_HANDLE;
    }
    if (!e->pipe[0]) {
        for (uint32_t fi = 0u; fi < VK_TARGET_FMT_COUNT; fi++) {
            if (e->pipe[fi]) vkDestroyPipeline(c->dev, e->pipe[fi], NULL);
            e->pipe[fi] = VK_NULL_HANDLE;
        }
        if (e->pl) vkDestroyPipelineLayout(c->dev, e->pl, NULL);
        vkDestroyDescriptorSetLayout(c->dev, e->dsl, NULL);
        vkDestroySampler(c->dev, e->sampler, NULL);
        vkDestroySamplerYcbcrConversion(c->dev, e->conv, NULL);
        return -1;
    }

    if (c->sm_tex_lut_frag) {
        VkDescriptorSetLayoutBinding b_lut[2];
        memset(b_lut, 0, sizeof(b_lut));
        b_lut[0] = b;
        b_lut[1].binding = 1;
        b_lut[1].descriptorType = VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER;
        b_lut[1].descriptorCount = 1;
        b_lut[1].stageFlags = VK_SHADER_STAGE_FRAGMENT_BIT;
        dslci.bindingCount = 2;
        dslci.pBindings = b_lut;
        if (vkCreateDescriptorSetLayout(c->dev, &dslci, NULL, &e->dsl_lut) == VK_SUCCESS) {
            e->pl_lut = create_pl(c->dev, e->dsl_lut);
            for (uint32_t fi = 0u; fi < VK_TARGET_FMT_COUNT; fi++) {
                e->pipe_lut[fi] = (e->pl_lut && c->rp_clear[fi])
                    ? create_quad_pipeline_rp(c, e->pl_lut, c->sm_tex_lut_frag, c->rp_clear[fi])
                    : VK_NULL_HANDLE;
            }
        }
    }

    e->format = fmt;
    e->swap_chroma = swap_chroma;
    e->model = model;
    e->range = range;
    e->siting_x = siting_x;
    e->siting_y = siting_y;
    e->filter = filter;
    e->in_use = 1;
    return slot;
}

static void vk_free_texture_slot(VkCtx *c, VkTexSlot *t);
static void vk_free_target_slot(VkCtx *c, VkTargetSlot *t);

static void vk_clear_lut_ctx(VkCtx *c) {
    if (!c) return;
    if (c->lut_view || c->lut_image || c->lut_mem || c->has_lut) {
        if (c->dev != VK_NULL_HANDLE) vkDeviceWaitIdle(c->dev);
        if (c->lut_view) vkDestroyImageView(c->dev, c->lut_view, NULL);
        if (c->lut_image) vkDestroyImage(c->dev, c->lut_image, NULL);
        if (c->lut_mem) vkFreeMemory(c->dev, c->lut_mem, NULL);
        c->lut_view = VK_NULL_HANDLE;
        c->lut_image = VK_NULL_HANDLE;
        c->lut_mem = VK_NULL_HANDLE;
        c->lut_size = 0;
        c->has_lut = 0;
    }
}

static void vein_vk_destroy_ctx(VkCtx *c) {
    if (!c) return;
    if (c->dev != VK_NULL_HANDLE) {
        vkDeviceWaitIdle(c->dev);
    }
    c->in_frame = 0;

    vk_clear_lut_ctx(c);

    if (c->rb_mapped && c->rb_mem) {
        vkUnmapMemory(c->dev, c->rb_mem);
        c->rb_mapped = NULL;
    }
    if (c->rb_mem) { vkFreeMemory(c->dev, c->rb_mem, NULL); c->rb_mem = VK_NULL_HANDLE; }
    if (c->rb_buf) { vkDestroyBuffer(c->dev, c->rb_buf, NULL); c->rb_buf = VK_NULL_HANDLE; }
    c->rb_cap = 0;
    c->rb_coherent = 0;

    if (c->up_mapped && c->up_mem) {
        vkUnmapMemory(c->dev, c->up_mem);
        c->up_mapped = NULL;
    }
    if (c->up_mem) { vkFreeMemory(c->dev, c->up_mem, NULL); c->up_mem = VK_NULL_HANDLE; }
    if (c->up_buf) { vkDestroyBuffer(c->dev, c->up_buf, NULL); c->up_buf = VK_NULL_HANDLE; }
    c->up_cap = 0;

    for (uint32_t i = 0; i < MAX_VK_TEXS; i++) {
        vk_free_texture_slot(c, &c->texs[i]);
    }
    for (uint32_t i = 0; i < MAX_VK_TARGETS; i++) {
        vk_free_target_slot(c, &c->targets[i]);
    }
    for (uint32_t i = 0; i < MAX_VK_YCBCR; i++) {
        VkYcbcrEntry *e = &c->ycbcr_cache[i];
        if (e->in_use) {
            for (uint32_t fi = 0u; fi < VK_TARGET_FMT_COUNT; fi++) {
                if (e->pipe_lut[fi]) vkDestroyPipeline(c->dev, e->pipe_lut[fi], NULL);
                if (e->pipe[fi]) vkDestroyPipeline(c->dev, e->pipe[fi], NULL);
            }
            if (e->pl_lut) vkDestroyPipelineLayout(c->dev, e->pl_lut, NULL);
            if (e->dsl_lut) vkDestroyDescriptorSetLayout(c->dev, e->dsl_lut, NULL);
            if (e->pl) vkDestroyPipelineLayout(c->dev, e->pl, NULL);
            if (e->dsl) vkDestroyDescriptorSetLayout(c->dev, e->dsl, NULL);
            if (e->sampler) vkDestroySampler(c->dev, e->sampler, NULL);
            if (e->conv) vkDestroySamplerYcbcrConversion(c->dev, e->conv, NULL);
            e->in_use = 0;
        }
    }
    for (uint32_t fi = 0u; fi < VK_TARGET_FMT_COUNT; fi++) {
        if (c->pipe_solid[fi]) vkDestroyPipeline(c->dev, c->pipe_solid[fi], NULL);
        if (c->pipe_solid_lut[fi]) vkDestroyPipeline(c->dev, c->pipe_solid_lut[fi], NULL);
        if (c->pipe_tex[fi]) vkDestroyPipeline(c->dev, c->pipe_tex[fi], NULL);
        if (c->pipe_tex_lut[fi]) vkDestroyPipeline(c->dev, c->pipe_tex_lut[fi], NULL);
        if (c->pipe_blur[fi]) vkDestroyPipeline(c->dev, c->pipe_blur[fi], NULL);
        if (c->pipe_blur_lut[fi]) vkDestroyPipeline(c->dev, c->pipe_blur_lut[fi], NULL);
    }
    if (c->pl_solid) vkDestroyPipelineLayout(c->dev, c->pl_solid, NULL);
    if (c->pl_solid_lut) vkDestroyPipelineLayout(c->dev, c->pl_solid_lut, NULL);
    if (c->pl_tex) vkDestroyPipelineLayout(c->dev, c->pl_tex, NULL);
    if (c->pl_tex_lut) vkDestroyPipelineLayout(c->dev, c->pl_tex_lut, NULL);
    if (c->dsl_solid) vkDestroyDescriptorSetLayout(c->dev, c->dsl_solid, NULL);
    if (c->dsl_solid_lut) vkDestroyDescriptorSetLayout(c->dev, c->dsl_solid_lut, NULL);
    if (c->dsl_tex) vkDestroyDescriptorSetLayout(c->dev, c->dsl_tex, NULL);
    if (c->dsl_tex_lut) vkDestroyDescriptorSetLayout(c->dev, c->dsl_tex_lut, NULL);
    if (c->linear_sampler) vkDestroySampler(c->dev, c->linear_sampler, NULL);
    if (c->sm_quad_vert) vkDestroyShaderModule(c->dev, c->sm_quad_vert, NULL);
    if (c->sm_solid_frag) vkDestroyShaderModule(c->dev, c->sm_solid_frag, NULL);
    if (c->sm_solid_lut_frag) vkDestroyShaderModule(c->dev, c->sm_solid_lut_frag, NULL);
    if (c->sm_tex_frag) vkDestroyShaderModule(c->dev, c->sm_tex_frag, NULL);
    if (c->sm_tex_lut_frag) vkDestroyShaderModule(c->dev, c->sm_tex_lut_frag, NULL);
    if (c->sm_blur_frag) vkDestroyShaderModule(c->dev, c->sm_blur_frag, NULL);
    if (c->sm_blur_lut_frag) vkDestroyShaderModule(c->dev, c->sm_blur_lut_frag, NULL);
    for (uint32_t fi = 0u; fi < VK_TARGET_FMT_COUNT; fi++) {
        if (c->rp_clear[fi]) vkDestroyRenderPass(c->dev, c->rp_clear[fi], NULL);
        if (c->rp_load[fi]) vkDestroyRenderPass(c->dev, c->rp_load[fi], NULL);
    }
    if (c->tex_desc_pool) vkDestroyDescriptorPool(c->dev, c->tex_desc_pool, NULL);
    for (uint32_t i = 0; i < VK_FRAME_SLOTS; i++) {
        if (c->frame_desc_pools[i]) {
            vkDestroyDescriptorPool(c->dev, c->frame_desc_pools[i], NULL);
            c->frame_desc_pools[i] = VK_NULL_HANDLE;
        }
        if (c->frame_sync_sems[i]) {
            vkDestroySemaphore(c->dev, c->frame_sync_sems[i], NULL);
            c->frame_sync_sems[i] = VK_NULL_HANDLE;
        }
        for (uint32_t j = 0; j < VK_MAX_FRAME_DMABUFS; j++) {
            if (c->frame_wait_sems[i][j]) {
                vkDestroySemaphore(c->dev, c->frame_wait_sems[i][j], NULL);
                c->frame_wait_sems[i][j] = VK_NULL_HANDLE;
            }
        }
        c->frame_dmabuf_count[i] = 0;
        if (c->frame_fences[i]) {
            vkDestroyFence(c->dev, c->frame_fences[i], NULL);
            c->frame_fences[i] = VK_NULL_HANDLE;
        }
        c->frame_pending[i] = 0;
        c->frame_desc_dirty[i] = 0;
    }
    if (c->oneshot_fence) { vkDestroyFence(c->dev, c->oneshot_fence, NULL); c->oneshot_fence = VK_NULL_HANDLE; }
    if (c->cmd_pool) vkDestroyCommandPool(c->dev, c->cmd_pool, NULL);
    if (c->dev) vkDestroyDevice(c->dev, NULL);
    if (c->inst) vkDestroyInstance(c->inst, NULL);
    if (c->gbm) {
        gbm_device_destroy(c->gbm);
        c->gbm = NULL;
    }
    if (c->gbm_owned_fd >= 0) {
        close(c->gbm_owned_fd);
        c->gbm_owned_fd = -1;
    }
    c->gbm_drm_fd = -1;
    c->gbm_drm_rdev = 0u;
    c->in_use = 0;
}

static VkSemaphore vk_create_sync_fd_semaphore(VkCtx *c) {
    if (!c || !c->dev || !c->has_ext_sem || !c->p_vkGetSemaphoreFdKHR) {
        return VK_NULL_HANDLE;
    }
    VkExportSemaphoreCreateInfo esci;
    memset(&esci, 0, sizeof(esci));
    esci.sType = VK_STRUCTURE_TYPE_EXPORT_SEMAPHORE_CREATE_INFO;
    esci.handleTypes = VK_EXTERNAL_SEMAPHORE_HANDLE_TYPE_SYNC_FD_BIT;
    VkSemaphoreCreateInfo sci;
    memset(&sci, 0, sizeof(sci));
    sci.sType = VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO;
    sci.pNext = &esci;
    VkSemaphore sem = VK_NULL_HANDLE;
    if (vkCreateSemaphore(c->dev, &sci, NULL, &sem) != VK_SUCCESS) {
        return VK_NULL_HANDLE;
    }
    return sem;
}

uint64_t vein_vk_create(uint64_t drm_dev_t, int32_t prefer_software) {
    uint32_t slot = MAX_VK_CTXS;
    for (uint32_t i = 0; i < MAX_VK_CTXS; i++) {
        if (!g_vk_ctxs[i].in_use) { slot = i; break; }
    }
    if (slot >= MAX_VK_CTXS) return 0u;
    VkCtx *c = &g_vk_ctxs[slot];
    uint32_t old_gen = c->gen;
    memset(c, 0, sizeof(*c));
    c->gen = old_gen;
    c->gbm_drm_fd = -1;
    c->gbm_owned_fd = -1;

    VkApplicationInfo app;
    memset(&app, 0, sizeof(app));
    app.sType = VK_STRUCTURE_TYPE_APPLICATION_INFO;
    app.pApplicationName = "vein";
    app.apiVersion = VK_API_VERSION_1_3;

    VkInstanceCreateInfo ici;
    memset(&ici, 0, sizeof(ici));
    ici.sType = VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO;
    ici.pApplicationInfo = &app;

    if (vkCreateInstance(&ici, NULL, &c->inst) != VK_SUCCESS) {
        return 0u;
    }

    uint32_t dev_count = 0;
    if (vkEnumeratePhysicalDevices(c->inst, &dev_count, NULL) != VK_SUCCESS || dev_count == 0) {
        vkDestroyInstance(c->inst, NULL);
        return 0u;
    }
    uint32_t dev_cap = dev_count;
    VkPhysicalDevice *devs = (VkPhysicalDevice *)calloc(dev_cap, sizeof(VkPhysicalDevice));
    if (!devs) {
        vkDestroyInstance(c->inst, NULL);
        return 0u;
    }
    VkResult dev_enum_res = VK_INCOMPLETE;
    for (int attempt = 0; attempt < 3; attempt++) {
        dev_count = dev_cap;
        dev_enum_res = vkEnumeratePhysicalDevices(c->inst, &dev_count, devs);
        if (dev_enum_res != VK_INCOMPLETE) break;
    }
    if (dev_enum_res != VK_SUCCESS) {
        free(devs);
        vkDestroyInstance(c->inst, NULL);
        return 0u;
    }
    if (dev_count > dev_cap) dev_count = dev_cap;

    VkPhysicalDevice chosen = VK_NULL_HANDLE;
    int chosen_score = -1;
    uint32_t req_maj = (drm_dev_t != 0u) ? (uint32_t)major((dev_t)drm_dev_t) : 0u;
    uint32_t req_min = (drm_dev_t != 0u) ? (uint32_t)minor((dev_t)drm_dev_t) : 0u;

    for (uint32_t i = 0; i < dev_count; i++) {
        if (devs[i] == VK_NULL_HANDLE) continue;
        uint32_t ec = 0;
        if (vkEnumerateDeviceExtensionProperties(devs[i], NULL, &ec, NULL) != VK_SUCCESS) continue;
        uint32_t ec_cap = ec;
        VkExtensionProperties *ep = ec ? (VkExtensionProperties *)calloc(ec, sizeof(VkExtensionProperties)) : NULL;
        if (ec && !ep) continue;
        if (ep) {
            if (vkEnumerateDeviceExtensionProperties(devs[i], NULL, &ec, ep) != VK_SUCCESS) {
                free(ep);
                continue;
            }
            if (ec > ec_cap) ec = ec_cap;
        }

        VkPhysicalDeviceProperties2 p2;
        memset(&p2, 0, sizeof(p2));
        p2.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_PROPERTIES_2;
        VkPhysicalDeviceDrmPropertiesEXT drm_p;
        memset(&drm_p, 0, sizeof(drm_p));
        drm_p.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_DRM_PROPERTIES_EXT;
        if (ep && has_dev_ext(ep, ec, VK_EXT_PHYSICAL_DEVICE_DRM_EXTENSION_NAME)) {
            p2.pNext = &drm_p;
        }
        vkGetPhysicalDeviceProperties2(devs[i], &p2);

        int score = 0;
        if (drm_dev_t != 0u && p2.pNext != NULL) {
            if ((drm_p.hasRender && (uint32_t)drm_p.renderMajor == req_maj && (uint32_t)drm_p.renderMinor == req_min) ||
                (drm_p.hasPrimary && (uint32_t)drm_p.primaryMajor == req_maj && (uint32_t)drm_p.primaryMinor == req_min)) {
                score = 1000;
            }
        }
        if (score == 0) {
            VkPhysicalDeviceType t = p2.properties.deviceType;
            if (prefer_software && t == VK_PHYSICAL_DEVICE_TYPE_CPU) score = 500;
            else if (t == VK_PHYSICAL_DEVICE_TYPE_DISCRETE_GPU) score = 300;
            else if (t == VK_PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU) score = 200;
            else if (t == VK_PHYSICAL_DEVICE_TYPE_VIRTUAL_GPU) score = 150;
            else if (t == VK_PHYSICAL_DEVICE_TYPE_CPU) score = 100;
            else score = 50;
        }
        if (score > chosen_score) {
            chosen_score = score;
            chosen = devs[i];
            strncpy(c->dev_name, p2.properties.deviceName, sizeof(c->dev_name) - 1u);
            c->dev_name[sizeof(c->dev_name) - 1u] = '\0';
        }
        free(ep);
    }
    free(devs);

    if (chosen == VK_NULL_HANDLE) {
        vkDestroyInstance(c->inst, NULL);
        return 0u;
    }
    c->phys = chosen;
    vkGetPhysicalDeviceMemoryProperties(c->phys, &c->mem_props);

    // Find graphics queue family
    uint32_t qf_count = 0;
    vkGetPhysicalDeviceQueueFamilyProperties(c->phys, &qf_count, NULL);
    VkQueueFamilyProperties *qfs = qf_count ? (VkQueueFamilyProperties *)calloc(qf_count, sizeof(VkQueueFamilyProperties)) : NULL;
    if (!qfs) {
        vkDestroyInstance(c->inst, NULL);
        return 0u;
    }
    vkGetPhysicalDeviceQueueFamilyProperties(c->phys, &qf_count, qfs);
    uint32_t qf = UINT32_MAX;
    for (uint32_t i = 0; i < qf_count; i++) {
        if (qfs[i].queueFlags & VK_QUEUE_GRAPHICS_BIT) { qf = i; break; }
    }
    free(qfs);
    if (qf == UINT32_MAX) {
        vkDestroyInstance(c->inst, NULL);
        return 0u;
    }
    c->queue_family = qf;

    // Collect supported device extensions
    uint32_t ec = 0;
    vkEnumerateDeviceExtensionProperties(c->phys, NULL, &ec, NULL);
    VkExtensionProperties *ep = ec ? (VkExtensionProperties *)calloc(ec, sizeof(VkExtensionProperties)) : NULL;
    if (ep) vkEnumerateDeviceExtensionProperties(c->phys, NULL, &ec, ep);

    const char *exts[8];
    uint32_t ext_n = 0;
    int has_mem_fd = ep && has_dev_ext(ep, ec, VK_KHR_EXTERNAL_MEMORY_FD_EXTENSION_NAME);
    int has_dmabuf = ep && has_dev_ext(ep, ec, VK_EXT_EXTERNAL_MEMORY_DMA_BUF_EXTENSION_NAME);
    int has_mod    = ep && has_dev_ext(ep, ec, VK_EXT_IMAGE_DRM_FORMAT_MODIFIER_EXTENSION_NAME);
    int has_sem_fd = ep && has_dev_ext(ep, ec, VK_KHR_EXTERNAL_SEMAPHORE_FD_EXTENSION_NAME);
    free(ep);

    if (has_mem_fd && has_dmabuf) {
        exts[ext_n++] = VK_KHR_EXTERNAL_MEMORY_FD_EXTENSION_NAME;
        exts[ext_n++] = VK_EXT_EXTERNAL_MEMORY_DMA_BUF_EXTENSION_NAME;
        c->has_dmabuf_import = 1;
    }
    if (has_mod && c->has_dmabuf_import) {
        exts[ext_n++] = VK_EXT_IMAGE_DRM_FORMAT_MODIFIER_EXTENSION_NAME;
        c->has_drm_modifier = 1;
    }
    if (has_sem_fd) {
        exts[ext_n++] = VK_KHR_EXTERNAL_SEMAPHORE_FD_EXTENSION_NAME;
        c->has_ext_sem = 1;
    }

    VkPhysicalDeviceSamplerYcbcrConversionFeatures ycbcr_feat;
    memset(&ycbcr_feat, 0, sizeof(ycbcr_feat));
    ycbcr_feat.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_SAMPLER_YCBCR_CONVERSION_FEATURES;
    VkPhysicalDeviceFeatures2 f2;
    memset(&f2, 0, sizeof(f2));
    f2.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_FEATURES_2;
    f2.pNext = &ycbcr_feat;
    vkGetPhysicalDeviceFeatures2(c->phys, &f2);
    c->has_ycbcr = ycbcr_feat.samplerYcbcrConversion ? 1 : 0;

    float prio = 1.0f;
    VkDeviceQueueCreateInfo qci;
    memset(&qci, 0, sizeof(qci));
    qci.sType = VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO;
    qci.queueFamilyIndex = qf;
    qci.queueCount = 1;
    qci.pQueuePriorities = &prio;

    VkDeviceCreateInfo dci;
    memset(&dci, 0, sizeof(dci));
    dci.sType = VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO;
    dci.pNext = &ycbcr_feat;
    dci.queueCreateInfoCount = 1;
    dci.pQueueCreateInfos = &qci;
    dci.enabledExtensionCount = ext_n;
    dci.ppEnabledExtensionNames = exts;

    if (vkCreateDevice(c->phys, &dci, NULL, &c->dev) != VK_SUCCESS) {
        vkDestroyInstance(c->inst, NULL);
        return 0u;
    }
    vkGetDeviceQueue(c->dev, qf, 0, &c->queue);

    c->p_vkGetMemoryFdPropertiesKHR = (PFN_vkGetMemoryFdPropertiesKHR)vkGetDeviceProcAddr(c->dev, "vkGetMemoryFdPropertiesKHR");
    c->p_vkImportSemaphoreFdKHR = (PFN_vkImportSemaphoreFdKHR)vkGetDeviceProcAddr(c->dev, "vkImportSemaphoreFdKHR");
    c->p_vkGetSemaphoreFdKHR = (PFN_vkGetSemaphoreFdKHR)vkGetDeviceProcAddr(c->dev, "vkGetSemaphoreFdKHR");

    VkCommandPoolCreateInfo cpci;
    memset(&cpci, 0, sizeof(cpci));
    cpci.sType = VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO;
    cpci.flags = VK_COMMAND_POOL_CREATE_RESET_COMMAND_BUFFER_BIT;
    cpci.queueFamilyIndex = qf;
    if (vkCreateCommandPool(c->dev, &cpci, NULL, &c->cmd_pool) != VK_SUCCESS) {
        vkDestroyDevice(c->dev, NULL);
        vkDestroyInstance(c->inst, NULL);
        return 0u;
    }

    VkCommandBufferAllocateInfo cbai;
    VkCommandBuffer all_cmds[1u + 2u * VK_FRAME_SLOTS];
    memset(&cbai, 0, sizeof(cbai));
    cbai.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO;
    cbai.commandPool = c->cmd_pool;
    cbai.level = VK_COMMAND_BUFFER_LEVEL_PRIMARY;
    cbai.commandBufferCount = 1u + 2u * VK_FRAME_SLOTS;
    if (vkAllocateCommandBuffers(c->dev, &cbai, all_cmds) != VK_SUCCESS) {
        vkDestroyCommandPool(c->dev, c->cmd_pool, NULL);
        vkDestroyDevice(c->dev, NULL);
        vkDestroyInstance(c->inst, NULL);
        return 0u;
    }
    c->oneshot_cmd = all_cmds[0];
    c->cmd_buf = c->oneshot_cmd;
    for (uint32_t i = 0; i < VK_FRAME_SLOTS; i++) {
        c->frame_cmds[i] = all_cmds[1u + i];
        c->frame_acq_cmds[i] = all_cmds[1u + VK_FRAME_SLOTS + i];
    }

    VkFenceCreateInfo fci;
    memset(&fci, 0, sizeof(fci));
    fci.sType = VK_STRUCTURE_TYPE_FENCE_CREATE_INFO;
    if (vkCreateFence(c->dev, &fci, NULL, &c->oneshot_fence) != VK_SUCCESS) {
        vkDestroyCommandPool(c->dev, c->cmd_pool, NULL);
        vkDestroyDevice(c->dev, NULL);
        vkDestroyInstance(c->inst, NULL);
        return 0u;
    }

    VkDescriptorPoolSize pool_sz;
    pool_sz.type = VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER;
    pool_sz.descriptorCount = 1024;
    VkDescriptorPoolCreateInfo dpci;
    memset(&dpci, 0, sizeof(dpci));
    dpci.sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO;
    dpci.flags = 0;
    dpci.maxSets = 512;
    dpci.poolSizeCount = 1;
    dpci.pPoolSizes = &pool_sz;
    for (uint32_t i = 0; i < VK_FRAME_SLOTS; i++) {
        if (vkCreateFence(c->dev, &fci, NULL, &c->frame_fences[i]) != VK_SUCCESS ||
            vkCreateDescriptorPool(c->dev, &dpci, NULL, &c->frame_desc_pools[i]) != VK_SUCCESS) {
            vein_vk_destroy_ctx(c);
            return 0u;
        }
        c->frame_sync_sems[i] = vk_create_sync_fd_semaphore(c);
        c->frame_desc_dirty[i] = 0;
        c->frame_pending[i] = 0;
    }
    c->frame_cursor = 0;
    c->active_frame_slot = 0;
    c->desc_pool = c->frame_desc_pools[0];

    VkDescriptorPoolSize tex_pool_sz;
    tex_pool_sz.type = VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER;
    tex_pool_sz.descriptorCount = MAX_VK_TEXS;
    VkDescriptorPoolCreateInfo tdpci;
    memset(&tdpci, 0, sizeof(tdpci));
    tdpci.sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO;
    tdpci.flags = VK_DESCRIPTOR_POOL_CREATE_FREE_DESCRIPTOR_SET_BIT;
    tdpci.maxSets = MAX_VK_TEXS;
    tdpci.poolSizeCount = 1;
    tdpci.pPoolSizes = &tex_pool_sz;
    if (vkCreateDescriptorPool(c->dev, &tdpci, NULL, &c->tex_desc_pool) != VK_SUCCESS) {
        c->tex_desc_pool = VK_NULL_HANDLE;
    }

    if (init_vk_pipelines(c) != 0) {
        vein_vk_destroy_ctx(c);
        return 0u;
    }

    c->gen = (c->gen + 1u) ? (c->gen + 1u) : 1u;
    c->in_use = 1;
    return vk_mk_h(c->gen, slot);
}

static void vk_wait_all_frames(VkCtx *c) {
    if (!c || !c->dev) return;
    for (uint32_t i = 0; i < VK_FRAME_SLOTS; i++) {
        if (c->frame_pending[i] && c->frame_fences[i]) {
            vkWaitForFences(c->dev, 1, &c->frame_fences[i], VK_TRUE, UINT64_MAX);
            c->frame_pending[i] = 0;
        }
    }
}

static void vk_free_texture_slot(VkCtx *c, VkTexSlot *t) {
    if (!c || !t || !t->in_use) return;
    if (c->dev != VK_NULL_HANDLE) {
        if (t->cached_ds && c->tex_desc_pool) {
            vkFreeDescriptorSets(c->dev, c->tex_desc_pool, 1, &t->cached_ds);
        }
        if (t->view) vkDestroyImageView(c->dev, t->view, NULL);
        if (t->image) vkDestroyImage(c->dev, t->image, NULL);
        for (uint32_t m = 0; m < t->mem_count; m++) {
            if (t->mem[m]) vkFreeMemory(c->dev, t->mem[m], NULL);
        }
    }
    if (t->has_dmabuf_fd && t->dmabuf_fd >= 0) {
        close(t->dmabuf_fd);
    }
    t->dmabuf_fd = -1;
    t->has_dmabuf_fd = 0;
    t->is_dmabuf = 0;
    t->image = VK_NULL_HANDLE;
    t->view = VK_NULL_HANDLE;
    for (uint32_t m = 0; m < VEIN_VK_MAX_PLANES; m++) {
        t->mem[m] = VK_NULL_HANDLE;
    }
    t->mem_count = 0;
    t->cached_ds = VK_NULL_HANDLE;
    t->pending_destroy = 0;
    t->in_use = 0;
}

static void vk_free_target_slot(VkCtx *c, VkTargetSlot *t) {
    if (!c || !t || !t->in_use) return;
    if (c->dev != VK_NULL_HANDLE) {
        if (t->fb) vkDestroyFramebuffer(c->dev, t->fb, NULL);
        if (t->capture_view) vkDestroyImageView(c->dev, t->capture_view, NULL);
        if (t->capture_image) vkDestroyImage(c->dev, t->capture_image, NULL);
        if (t->capture_mem) vkFreeMemory(c->dev, t->capture_mem, NULL);
        if (t->view) vkDestroyImageView(c->dev, t->view, NULL);
        if (t->image) vkDestroyImage(c->dev, t->image, NULL);
        if (t->mem) vkFreeMemory(c->dev, t->mem, NULL);
    }
    if (t->gbm_bo) { gbm_bo_destroy(t->gbm_bo); t->gbm_bo = NULL; }
    if (t->has_dmabuf_fd && t->dmabuf_fd >= 0) {
        close(t->dmabuf_fd);
    }
    t->dmabuf_fd = -1;
    t->has_dmabuf_fd = 0;
    t->has_last_frame = 0;
    t->last_frame_slot = 0;
    t->image = VK_NULL_HANDLE;
    t->mem = VK_NULL_HANDLE;
    t->view = VK_NULL_HANDLE;
    t->capture_image = VK_NULL_HANDLE;
    t->capture_mem = VK_NULL_HANDLE;
    t->capture_view = VK_NULL_HANDLE;
    t->fb = VK_NULL_HANDLE;
    t->pending_destroy = 0;
    t->in_use = 0;
}

static void vk_flush_deferred_destroy(VkCtx *c) {
    if (!c || c->in_frame || c->dev == VK_NULL_HANDLE) return;
    int any = 0;
    for (uint32_t i = 0; i < MAX_VK_TEXS && !any; i++) {
        if (c->texs[i].in_use && c->texs[i].pending_destroy) any = 1;
    }
    for (uint32_t i = 0; i < MAX_VK_TARGETS && !any; i++) {
        if (c->targets[i].in_use && c->targets[i].pending_destroy) any = 1;
    }
    if (!any) return;
    vk_wait_all_frames(c);
    vkDeviceWaitIdle(c->dev);
    for (uint32_t i = 0; i < MAX_VK_TEXS; i++) {
        if (c->texs[i].in_use && c->texs[i].pending_destroy) {
            vk_free_texture_slot(c, &c->texs[i]);
        }
    }
    for (uint32_t i = 0; i < MAX_VK_TARGETS; i++) {
        if (c->targets[i].in_use && c->targets[i].pending_destroy) {
            vk_free_target_slot(c, &c->targets[i]);
        }
    }
}

void vein_vk_destroy(uint64_t ctx_id) {
    VkCtx *c = get_vk(ctx_id);
    if (!c) return;
    vein_vk_destroy_ctx(c);
}

int32_t vein_vk_has_dmabuf_import(uint64_t ctx_id) {
    VkCtx *c = get_vk(ctx_id);
    return (c && c->has_dmabuf_import && c->has_drm_modifier) ? 1 : 0;
}

int32_t vein_vk_has_ycbcr(uint64_t ctx_id) {
    VkCtx *c = get_vk(ctx_id);
    return (c && c->has_ycbcr) ? 1 : 0;
}

int32_t vein_vk_has_external_semaphore(uint64_t ctx_id) {
    VkCtx *c = get_vk(ctx_id);
    return (c && c->has_ext_sem) ? 1 : 0;
}

int32_t vein_vk_device_name(uint64_t ctx_id, uint8_t *out_buf, size_t cap) {
    VkCtx *c = get_vk(ctx_id);
    if (!c || !out_buf || cap == 0u) return -1;
    size_t len = strlen(c->dev_name);
    if (len >= cap) len = cap - 1u;
    memcpy(out_buf, c->dev_name, len);
    out_buf[len] = '\0';
    return (int32_t)len;
}

static int create_image_2d(
    VkCtx *c,
    uint32_t w, uint32_t h,
    VkFormat fmt,
    VkImageUsageFlags usage,
    VkImage *out_img,
    VkDeviceMemory *out_mem,
    VkImageView *out_view
) {
    VkImageCreateInfo ici;
    memset(&ici, 0, sizeof(ici));
    ici.sType = VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO;
    ici.imageType = VK_IMAGE_TYPE_2D;
    ici.format = fmt;
    ici.extent.width = w;
    ici.extent.height = h;
    ici.extent.depth = 1;
    ici.mipLevels = 1;
    ici.arrayLayers = 1;
    ici.samples = VK_SAMPLE_COUNT_1_BIT;
    ici.tiling = VK_IMAGE_TILING_OPTIMAL;
    ici.usage = usage;
    ici.sharingMode = VK_SHARING_MODE_EXCLUSIVE;
    ici.initialLayout = VK_IMAGE_LAYOUT_UNDEFINED;
    if (vkCreateImage(c->dev, &ici, NULL, out_img) != VK_SUCCESS) return -1;

    VkMemoryRequirements mr;
    vkGetImageMemoryRequirements(c->dev, *out_img, &mr);
    uint32_t mt = find_mem_type(c, mr.memoryTypeBits, VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT);
    if (mt == UINT32_MAX) {
        vkDestroyImage(c->dev, *out_img, NULL);
        return -1;
    }
    VkMemoryAllocateInfo mai;
    memset(&mai, 0, sizeof(mai));
    mai.sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO;
    mai.allocationSize = mr.size;
    mai.memoryTypeIndex = mt;
    if (vkAllocateMemory(c->dev, &mai, NULL, out_mem) != VK_SUCCESS) {
        vkDestroyImage(c->dev, *out_img, NULL);
        return -1;
    }
    if (vkBindImageMemory(c->dev, *out_img, *out_mem, 0) != VK_SUCCESS) {
        vkFreeMemory(c->dev, *out_mem, NULL);
        vkDestroyImage(c->dev, *out_img, NULL);
        return -1;
    }
    VkImageViewCreateInfo ivci;
    memset(&ivci, 0, sizeof(ivci));
    ivci.sType = VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO;
    ivci.image = *out_img;
    ivci.viewType = VK_IMAGE_VIEW_TYPE_2D;
    ivci.format = fmt;
    ivci.subresourceRange.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
    ivci.subresourceRange.levelCount = 1;
    ivci.subresourceRange.layerCount = 1;
    if (vkCreateImageView(c->dev, &ivci, NULL, out_view) != VK_SUCCESS) {
        vkFreeMemory(c->dev, *out_mem, NULL);
        vkDestroyImage(c->dev, *out_img, NULL);
        return -1;
    }
    return 0;
}

uint64_t vein_vk_create_target(uint64_t ctx_id, int32_t width, int32_t height, uint32_t fourcc) {
    VkCtx *c = get_vk(ctx_id);
    if (!c || width <= 0 || height <= 0) return 0u;

    VkFormat vk_fmt = (fourcc != 0u) ? fourcc_to_vk(fourcc) : c->rp_format;
    int fi = vk_fmt_to_target_idx(vk_fmt);
    if (vk_fmt == VK_FORMAT_UNDEFINED || fi < 0 || fi >= (int)VK_TARGET_FMT_COUNT) {
        return 0u;
    }
    uint8_t fmt_idx = (uint8_t)fi;
    if (!c->rp_clear[fmt_idx] || !c->rp_load[fmt_idx]) {
        return 0u;
    }

    uint32_t idx = MAX_VK_TARGETS;
    for (uint32_t i = 0; i < MAX_VK_TARGETS; i++) {
        if (!c->targets[i].in_use) { idx = i; break; }
    }
    if (idx >= MAX_VK_TARGETS) return 0u;

    int64_t cap_w64 = ((int64_t)width + 3) / 4;
    int64_t cap_h64 = ((int64_t)height + 3) / 4;
    if (cap_w64 < 1) cap_w64 = 1;
    if (cap_h64 < 1) cap_h64 = 1;

    VkTargetSlot *t = &c->targets[idx];
    uint32_t old_gen = t->gen;
    memset(t, 0, sizeof(*t));
    t->gen = old_gen;
    t->dmabuf_fd = -1;
    t->has_dmabuf_fd = 0u;
    t->has_last_frame = 0u;
    t->last_frame_slot = 0u;
    t->width = width;
    t->height = height;
    t->cap_w = (int32_t)cap_w64;
    t->cap_h = (int32_t)cap_h64;
    t->format = vk_fmt;
    t->current_layout = VK_IMAGE_LAYOUT_UNDEFINED;
    t->fourcc = fourcc;
    t->fmt_idx = fmt_idx;
    t->is_scanout = 0u;

    if (create_image_2d(c, (uint32_t)width, (uint32_t)height, t->format,
                        VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT | VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT,
                        &t->image, &t->mem, &t->view) != 0) {
        return 0u;
    }
    if (create_image_2d(c, (uint32_t)t->cap_w, (uint32_t)t->cap_h, t->format,
                        VK_IMAGE_USAGE_SAMPLED_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT,
                        &t->capture_image, &t->capture_mem, &t->capture_view) != 0) {
        vkDestroyImageView(c->dev, t->view, NULL);
        vkDestroyImage(c->dev, t->image, NULL);
        vkFreeMemory(c->dev, t->mem, NULL);
        return 0u;
    }

    VkFramebufferCreateInfo fci;
    memset(&fci, 0, sizeof(fci));
    fci.sType = VK_STRUCTURE_TYPE_FRAMEBUFFER_CREATE_INFO;
    fci.renderPass = c->rp_clear[fmt_idx];
    fci.attachmentCount = 1;
    fci.pAttachments = &t->view;
    fci.width = (uint32_t)width;
    fci.height = (uint32_t)height;
    fci.layers = 1;
    if (vkCreateFramebuffer(c->dev, &fci, NULL, &t->fb) != VK_SUCCESS) {
        vkDestroyImageView(c->dev, t->capture_view, NULL);
        vkDestroyImage(c->dev, t->capture_image, NULL);
        vkFreeMemory(c->dev, t->capture_mem, NULL);
        vkDestroyImageView(c->dev, t->view, NULL);
        vkDestroyImage(c->dev, t->image, NULL);
        vkFreeMemory(c->dev, t->mem, NULL);
        return 0u;
    }

    t->gen = (t->gen + 1u) ? (t->gen + 1u) : 1u;
    t->in_use = 1;
    return vk_mk_h(t->gen, idx);
}

static int vk_scanout_modifier_supported(VkCtx *c, VkFormat fmt, uint64_t modifier) {
    VkDrmFormatModifierPropertiesListEXT mod_list;
    memset(&mod_list, 0, sizeof(mod_list));
    mod_list.sType = VK_STRUCTURE_TYPE_DRM_FORMAT_MODIFIER_PROPERTIES_LIST_EXT;

    VkFormatProperties2 fp2;
    memset(&fp2, 0, sizeof(fp2));
    fp2.sType = VK_STRUCTURE_TYPE_FORMAT_PROPERTIES_2;
    fp2.pNext = &mod_list;

    vkGetPhysicalDeviceFormatProperties2(c->phys, fmt, &fp2);
    if (mod_list.drmFormatModifierCount == 0u) return 0;

    VkDrmFormatModifierPropertiesEXT *props = (VkDrmFormatModifierPropertiesEXT *)calloc(
        mod_list.drmFormatModifierCount, sizeof(VkDrmFormatModifierPropertiesEXT)
    );
    if (!props) return 0;

    mod_list.pDrmFormatModifierProperties = props;
    vkGetPhysicalDeviceFormatProperties2(c->phys, fmt, &fp2);

    const VkFormatFeatureFlags req_feats =
        VK_FORMAT_FEATURE_COLOR_ATTACHMENT_BIT | VK_FORMAT_FEATURE_BLIT_SRC_BIT;
    int ok = 0;
    for (uint32_t m = 0; m < mod_list.drmFormatModifierCount; m++) {
        if (props[m].drmFormatModifier == modifier) {
            if ((props[m].drmFormatModifierTilingFeatures & req_feats) == req_feats) {
                ok = 1;
            }
            break;
        }
    }
    free(props);
    return ok;
}

uint64_t vein_vk_create_scanout_target(
    uint64_t ctx_id,
    int32_t drm_fd,
    int32_t width,
    int32_t height,
    uint32_t fourcc,
    int32_t *out_dmabuf_fd,
    uint32_t *out_stride,
    uint64_t *out_modifier
) {
    if (out_dmabuf_fd) *out_dmabuf_fd = -1;
    if (out_stride) *out_stride = 0u;
    if (out_modifier) *out_modifier = DRM_FORMAT_MOD_INVALID;

    VkCtx *c = get_vk(ctx_id);
    if (!c || drm_fd < 0 || width <= 0 || height <= 0 ||
        !out_dmabuf_fd || !out_stride || !out_modifier) {
        return 0u;
    }
    if (!c->has_dmabuf_import || !c->p_vkGetMemoryFdPropertiesKHR) {
        return 0u;
    }

    uint32_t fmt = (fourcc != 0u) ? fourcc : DRM_FORMAT_XRGB8888;
    VkFormat vk_fmt = fourcc_to_vk(fmt);
    int fi = vk_fmt_to_target_idx(vk_fmt);
    if (fi < 0 || fi >= (int)VK_TARGET_FMT_COUNT) {
        return 0u;
    }
    uint8_t fmt_idx = (uint8_t)fi;
    if (!c->rp_clear[fmt_idx] || !c->rp_load[fmt_idx] || !c->pipe_solid[fmt_idx] || !c->pipe_tex[fmt_idx]) {
        return 0u;
    }

    uint32_t idx = MAX_VK_TARGETS;
    for (uint32_t i = 0; i < MAX_VK_TARGETS; i++) {
        if (!c->targets[i].in_use) { idx = i; break; }
    }
    if (idx >= MAX_VK_TARGETS) return 0u;

    struct stat st;
    if (fstat(drm_fd, &st) != 0 || st.st_rdev == 0) {
        return 0u;
    }
    uint64_t dev_rdev = (uint64_t)st.st_rdev;
    if (!c->gbm) {
        // Hold a private CLOEXEC dup so the GBM device never references a caller
        // fd number that could be closed and reused for a different device.
        int owned_fd = fcntl(drm_fd, F_DUPFD_CLOEXEC, 3);
        if (owned_fd < 0) return 0u;
        c->gbm = gbm_create_device(owned_fd);
        if (!c->gbm) {
            close(owned_fd);
            return 0u;
        }
        c->gbm_owned_fd = owned_fd;
        c->gbm_drm_fd = owned_fd;
        c->gbm_drm_rdev = dev_rdev;
    } else if (dev_rdev != c->gbm_drm_rdev || c->gbm_owned_fd < 0) {
        return 0u;
    }

    struct gbm_bo *bo = gbm_bo_create(
        c->gbm,
        (uint32_t)width,
        (uint32_t)height,
        fmt,
        GBM_BO_USE_SCANOUT | GBM_BO_USE_RENDERING | GBM_BO_USE_LINEAR
    );
    if (!bo) {
        uint64_t linear_mod = DRM_FORMAT_MOD_LINEAR;
        bo = gbm_bo_create_with_modifiers(
            c->gbm,
            (uint32_t)width,
            (uint32_t)height,
            fmt,
            &linear_mod,
            1u
        );
    }
    if (!bo) return 0u;
    if (gbm_bo_get_plane_count(bo) != 1u) {
        gbm_bo_destroy(bo);
        return 0u;
    }

    int fd = gbm_bo_get_fd(bo);
    uint32_t stride = gbm_bo_get_stride(bo);
    uint32_t offset = gbm_bo_get_offset(bo, 0);
    uint64_t modifier = gbm_bo_get_modifier(bo);
    if (fd < 0 || stride == 0u) {
        if (fd >= 0) close(fd);
        gbm_bo_destroy(bo);
        return 0u;
    }

    VkImageUsageFlags usage =
        VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT |
        VK_IMAGE_USAGE_TRANSFER_SRC_BIT |
        VK_IMAGE_USAGE_TRANSFER_DST_BIT |
        VK_IMAGE_USAGE_SAMPLED_BIT;

    VkImage img = VK_NULL_HANDLE;
    if (c->has_drm_modifier && modifier != DRM_FORMAT_MOD_INVALID &&
        vk_scanout_modifier_supported(c, vk_fmt, modifier)) {
        VkSubresourceLayout plane;
        memset(&plane, 0, sizeof(plane));
        plane.offset = offset;
        plane.rowPitch = stride;

        VkImageDrmFormatModifierExplicitCreateInfoEXT mod_ci;
        memset(&mod_ci, 0, sizeof(mod_ci));
        mod_ci.sType = VK_STRUCTURE_TYPE_IMAGE_DRM_FORMAT_MODIFIER_EXPLICIT_CREATE_INFO_EXT;
        mod_ci.drmFormatModifier = modifier;
        mod_ci.drmFormatModifierPlaneCount = 1u;
        mod_ci.pPlaneLayouts = &plane;

        VkExternalMemoryImageCreateInfo ext_ci;
        memset(&ext_ci, 0, sizeof(ext_ci));
        ext_ci.sType = VK_STRUCTURE_TYPE_EXTERNAL_MEMORY_IMAGE_CREATE_INFO;
        ext_ci.pNext = &mod_ci;
        ext_ci.handleTypes = VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT;

        VkImageCreateInfo ici;
        memset(&ici, 0, sizeof(ici));
        ici.sType = VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO;
        ici.pNext = &ext_ci;
        ici.imageType = VK_IMAGE_TYPE_2D;
        ici.format = vk_fmt;
        ici.extent.width = (uint32_t)width;
        ici.extent.height = (uint32_t)height;
        ici.extent.depth = 1u;
        ici.mipLevels = 1u;
        ici.arrayLayers = 1u;
        ici.samples = VK_SAMPLE_COUNT_1_BIT;
        ici.tiling = VK_IMAGE_TILING_DRM_FORMAT_MODIFIER_EXT;
        ici.usage = usage;
        ici.sharingMode = VK_SHARING_MODE_EXCLUSIVE;
        ici.initialLayout = VK_IMAGE_LAYOUT_UNDEFINED;
        if (vkCreateImage(c->dev, &ici, NULL, &img) != VK_SUCCESS) {
            img = VK_NULL_HANDLE;
        }
    }

    if (img == VK_NULL_HANDLE && (modifier == DRM_FORMAT_MOD_LINEAR || modifier == DRM_FORMAT_MOD_INVALID)) {
        VkExternalMemoryImageCreateInfo ext_ci;
        memset(&ext_ci, 0, sizeof(ext_ci));
        ext_ci.sType = VK_STRUCTURE_TYPE_EXTERNAL_MEMORY_IMAGE_CREATE_INFO;
        ext_ci.handleTypes = VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT;

        VkImageCreateInfo ici;
        memset(&ici, 0, sizeof(ici));
        ici.sType = VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO;
        ici.pNext = &ext_ci;
        ici.imageType = VK_IMAGE_TYPE_2D;
        ici.format = vk_fmt;
        ici.extent.width = (uint32_t)width;
        ici.extent.height = (uint32_t)height;
        ici.extent.depth = 1u;
        ici.mipLevels = 1u;
        ici.arrayLayers = 1u;
        ici.samples = VK_SAMPLE_COUNT_1_BIT;
        ici.tiling = VK_IMAGE_TILING_LINEAR;
        ici.usage = usage;
        ici.sharingMode = VK_SHARING_MODE_EXCLUSIVE;
        ici.initialLayout = VK_IMAGE_LAYOUT_UNDEFINED;
        if (vkCreateImage(c->dev, &ici, NULL, &img) != VK_SUCCESS) {
            close(fd);
            gbm_bo_destroy(bo);
            return 0u;
        }

        VkImageSubresource subres;
        memset(&subres, 0, sizeof(subres));
        subres.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
        VkSubresourceLayout layout;
        memset(&layout, 0, sizeof(layout));
        vkGetImageSubresourceLayout(c->dev, img, &subres, &layout);
        if (layout.rowPitch != (VkDeviceSize)stride) {
            vkDestroyImage(c->dev, img, NULL);
            close(fd);
            gbm_bo_destroy(bo);
            return 0u;
        }

        VkMemoryRequirements lin_mr;
        vkGetImageMemoryRequirements(c->dev, img, &lin_mr);
        off_t fd_size = lseek(fd, 0, SEEK_END);
        if (fd_size >= 0) {
            (void)lseek(fd, 0, SEEK_SET);
            if ((uint64_t)fd_size < lin_mr.size) {
                vkDestroyImage(c->dev, img, NULL);
                close(fd);
                gbm_bo_destroy(bo);
                return 0u;
            }
        }
    }
    if (img == VK_NULL_HANDLE) {
        close(fd);
        gbm_bo_destroy(bo);
        return 0u;
    }

    int dup_fd = fcntl(fd, F_DUPFD_CLOEXEC, 3);
    if (dup_fd < 0) {
        vkDestroyImage(c->dev, img, NULL);
        close(fd);
        gbm_bo_destroy(bo);
        return 0u;
    }

    VkMemoryFdPropertiesKHR fd_props;
    memset(&fd_props, 0, sizeof(fd_props));
    fd_props.sType = VK_STRUCTURE_TYPE_MEMORY_FD_PROPERTIES_KHR;
    if (c->p_vkGetMemoryFdPropertiesKHR(c->dev, VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT, dup_fd, &fd_props) != VK_SUCCESS) {
        close(dup_fd);
        vkDestroyImage(c->dev, img, NULL);
        close(fd);
        gbm_bo_destroy(bo);
        return 0u;
    }

    VkMemoryRequirements mr;
    vkGetImageMemoryRequirements(c->dev, img, &mr);
    uint32_t mt = find_mem_type(c, mr.memoryTypeBits & fd_props.memoryTypeBits, 0);
    if (mt == UINT32_MAX) {
        close(dup_fd);
        vkDestroyImage(c->dev, img, NULL);
        close(fd);
        gbm_bo_destroy(bo);
        return 0u;
    }

    VkMemoryDedicatedAllocateInfo ded;
    memset(&ded, 0, sizeof(ded));
    ded.sType = VK_STRUCTURE_TYPE_MEMORY_DEDICATED_ALLOCATE_INFO;
    ded.image = img;

    VkImportMemoryFdInfoKHR imp;
    memset(&imp, 0, sizeof(imp));
    imp.sType = VK_STRUCTURE_TYPE_IMPORT_MEMORY_FD_INFO_KHR;
    imp.pNext = &ded;
    imp.handleType = VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT;
    imp.fd = dup_fd;

    VkMemoryAllocateInfo mai;
    memset(&mai, 0, sizeof(mai));
    mai.sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO;
    mai.pNext = &imp;
    mai.allocationSize = mr.size;
    mai.memoryTypeIndex = mt;

    VkDeviceMemory mem = VK_NULL_HANDLE;
    if (vkAllocateMemory(c->dev, &mai, NULL, &mem) != VK_SUCCESS) {
        close(dup_fd);
        vkDestroyImage(c->dev, img, NULL);
        close(fd);
        gbm_bo_destroy(bo);
        return 0u;
    }
    if (vkBindImageMemory(c->dev, img, mem, 0) != VK_SUCCESS) {
        vkFreeMemory(c->dev, mem, NULL);
        vkDestroyImage(c->dev, img, NULL);
        close(fd);
        gbm_bo_destroy(bo);
        return 0u;
    }

    VkImageViewCreateInfo ivci;
    memset(&ivci, 0, sizeof(ivci));
    ivci.sType = VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO;
    ivci.image = img;
    ivci.viewType = VK_IMAGE_VIEW_TYPE_2D;
    ivci.format = vk_fmt;
    ivci.subresourceRange.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
    ivci.subresourceRange.levelCount = 1u;
    ivci.subresourceRange.layerCount = 1u;
    VkImageView view = VK_NULL_HANDLE;
    if (vkCreateImageView(c->dev, &ivci, NULL, &view) != VK_SUCCESS) {
        vkFreeMemory(c->dev, mem, NULL);
        vkDestroyImage(c->dev, img, NULL);
        close(fd);
        gbm_bo_destroy(bo);
        return 0u;
    }

    int64_t cap_w64 = ((int64_t)width + 3) / 4;
    int64_t cap_h64 = ((int64_t)height + 3) / 4;
    if (cap_w64 < 1) cap_w64 = 1;
    if (cap_h64 < 1) cap_h64 = 1;
    int32_t cap_w = (int32_t)cap_w64;
    int32_t cap_h = (int32_t)cap_h64;
    VkImage cap_img = VK_NULL_HANDLE;
    VkDeviceMemory cap_mem = VK_NULL_HANDLE;
    VkImageView cap_view = VK_NULL_HANDLE;
    if (create_image_2d(c, (uint32_t)cap_w, (uint32_t)cap_h, vk_fmt,
                        VK_IMAGE_USAGE_SAMPLED_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT,
                        &cap_img, &cap_mem, &cap_view) != 0) {
        vkDestroyImageView(c->dev, view, NULL);
        vkFreeMemory(c->dev, mem, NULL);
        vkDestroyImage(c->dev, img, NULL);
        close(fd);
        gbm_bo_destroy(bo);
        return 0u;
    }

    VkFramebufferCreateInfo fci;
    memset(&fci, 0, sizeof(fci));
    fci.sType = VK_STRUCTURE_TYPE_FRAMEBUFFER_CREATE_INFO;
    fci.renderPass = c->rp_clear[fmt_idx];
    fci.attachmentCount = 1u;
    fci.pAttachments = &view;
    fci.width = (uint32_t)width;
    fci.height = (uint32_t)height;
    fci.layers = 1u;
    VkFramebuffer fb = VK_NULL_HANDLE;
    if (vkCreateFramebuffer(c->dev, &fci, NULL, &fb) != VK_SUCCESS) {
        vkDestroyImageView(c->dev, cap_view, NULL);
        vkDestroyImage(c->dev, cap_img, NULL);
        vkFreeMemory(c->dev, cap_mem, NULL);
        vkDestroyImageView(c->dev, view, NULL);
        vkFreeMemory(c->dev, mem, NULL);
        vkDestroyImage(c->dev, img, NULL);
        close(fd);
        gbm_bo_destroy(bo);
        return 0u;
    }

    int sync_dmabuf_fd = fcntl(fd, F_DUPFD_CLOEXEC, 3);
    VkTargetSlot *t = &c->targets[idx];
    uint32_t old_gen = t->gen;
    memset(t, 0, sizeof(*t));
    t->image = img;
    t->mem = mem;
    t->view = view;
    t->capture_image = cap_img;
    t->capture_mem = cap_mem;
    t->capture_view = cap_view;
    t->fb = fb;
    t->gbm_bo = bo;
    t->dmabuf_fd = sync_dmabuf_fd;
    t->has_dmabuf_fd = (sync_dmabuf_fd >= 0) ? 1u : 0u;
    t->has_last_frame = 0u;
    t->last_frame_slot = 0u;
    t->width = width;
    t->height = height;
    t->cap_w = cap_w;
    t->cap_h = cap_h;
    t->format = vk_fmt;
    t->current_layout = VK_IMAGE_LAYOUT_UNDEFINED;
    t->fourcc = fmt;
    t->fmt_idx = fmt_idx;
    t->is_scanout = 1u;
    t->gen = (old_gen + 1u) ? (old_gen + 1u) : 1u;
    t->in_use = 1u;

    *out_dmabuf_fd = fd;
    *out_stride = stride;
    *out_modifier = modifier;
    return vk_mk_h(t->gen, idx);
}

static int vk_pair_already_emitted(
    const uint32_t *fourccs,
    const uint64_t *mods,
    uint32_t count,
    uint32_t fourcc,
    uint64_t mod
) {
    for (uint32_t i = 0; i < count; i++) {
        if (fourccs[i] == fourcc && mods[i] == mod) return 1;
    }
    return 0;
}

int32_t vein_vk_query_dmabuf_formats(
    uint64_t ctx_id,
    uint32_t *out_fourccs,
    uint64_t *out_modifiers,
    uint32_t max_pairs
) {
    VkCtx *c = get_vk(ctx_id);
    if (!c || !out_fourccs || !out_modifiers || max_pairs == 0u) return 0;

    static const uint32_t k_priority_fourccs[] = {
        DRM_FORMAT_XRGB8888,
        DRM_FORMAT_ARGB8888,
        DRM_FORMAT_XBGR8888,
        DRM_FORMAT_ABGR8888,
        DRM_FORMAT_XRGB2101010,
        DRM_FORMAT_ARGB2101010,
        DRM_FORMAT_XBGR2101010,
        DRM_FORMAT_ABGR2101010,
        DRM_FORMAT_ABGR16161616F,
        DRM_FORMAT_XBGR16161616F,
        DRM_FORMAT_NV12,
        DRM_FORMAT_P010,
    };
    const size_t n_prio = sizeof(k_priority_fourccs) / sizeof(k_priority_fourccs[0]);
    uint32_t count = 0u;

    if (c->has_drm_modifier) {
        for (size_t i = 0; i < n_prio && count < max_pairs; i++) {
            uint32_t fourcc = k_priority_fourccs[i];
            if (fourcc_is_yuv(fourcc) && !c->has_ycbcr) continue;
            VkFormat fmt = fourcc_to_vk(fourcc);
            if (fmt == VK_FORMAT_UNDEFINED) continue;

            VkDrmFormatModifierPropertiesListEXT mod_list;
            memset(&mod_list, 0, sizeof(mod_list));
            mod_list.sType = VK_STRUCTURE_TYPE_DRM_FORMAT_MODIFIER_PROPERTIES_LIST_EXT;

            VkFormatProperties2 fp2;
            memset(&fp2, 0, sizeof(fp2));
            fp2.sType = VK_STRUCTURE_TYPE_FORMAT_PROPERTIES_2;
            fp2.pNext = &mod_list;

            vkGetPhysicalDeviceFormatProperties2(c->phys, fmt, &fp2);
            if (mod_list.drmFormatModifierCount == 0u) continue;

            VkDrmFormatModifierPropertiesEXT *props = (VkDrmFormatModifierPropertiesEXT *)calloc(
                mod_list.drmFormatModifierCount, sizeof(VkDrmFormatModifierPropertiesEXT)
            );
            if (!props) continue;

            mod_list.pDrmFormatModifierProperties = props;
            vkGetPhysicalDeviceFormatProperties2(c->phys, fmt, &fp2);

            // Prioritize DRM_FORMAT_MOD_LINEAR first when sampleable.
            for (uint32_t m = 0; m < mod_list.drmFormatModifierCount && count < max_pairs; m++) {
                if (props[m].drmFormatModifier == DRM_FORMAT_MOD_LINEAR &&
                    (props[m].drmFormatModifierTilingFeatures & VK_FORMAT_FEATURE_SAMPLED_IMAGE_BIT)) {
                    if (!vk_pair_already_emitted(out_fourccs, out_modifiers, count, fourcc, DRM_FORMAT_MOD_LINEAR)) {
                        out_fourccs[count] = fourcc;
                        out_modifiers[count] = DRM_FORMAT_MOD_LINEAR;
                        count++;
                    }
                    break;
                }
            }
            for (uint32_t m = 0; m < mod_list.drmFormatModifierCount && count < max_pairs; m++) {
                uint64_t mod = props[m].drmFormatModifier;
                if (mod == DRM_FORMAT_MOD_LINEAR) continue;
                if (props[m].drmFormatModifierTilingFeatures & VK_FORMAT_FEATURE_SAMPLED_IMAGE_BIT) {
                    if (!vk_pair_already_emitted(out_fourccs, out_modifiers, count, fourcc, mod)) {
                        out_fourccs[count] = fourcc;
                        out_modifiers[count] = mod;
                        count++;
                    }
                }
            }
            free(props);
        }
    }

    if (count == 0u) {
        static const uint32_t k_fallback[] = {
            DRM_FORMAT_XRGB8888,
            DRM_FORMAT_ARGB8888,
            DRM_FORMAT_XBGR8888,
            DRM_FORMAT_ABGR8888,
        };
        for (size_t i = 0; i < 4u && count < max_pairs; i++) {
            out_fourccs[count] = k_fallback[i];
            out_modifiers[count] = DRM_FORMAT_MOD_LINEAR;
            count++;
        }
    }
    return (int32_t)count;
}

void vein_vk_destroy_target(uint64_t ctx_id, uint64_t target_id) {
    VkCtx *c = get_vk(ctx_id);
    if (!c) return;
    VkTargetSlot *t = get_target(c, target_id);
    if (!t) return;
    if (c->in_frame) {
        // May already be recorded into c->frame_cmds[c->active_frame_slot] (and
        // still in use by end_frame's layout barrier); defer until after submit/wait.
        t->pending_destroy = 1;
        return;
    }
    if (c->dev != VK_NULL_HANDLE) {
        vkDeviceWaitIdle(c->dev);
    }
    vk_flush_deferred_destroy(c);
    vk_free_target_slot(c, t);
}

static int run_oneshot_begin(VkCtx *c) {
    // Preserve any active frame command buffer so a oneshot issued mid-frame
    // (upload_shm, update_shm, import_dmabuf, upload_lut, read_pixels) cannot
    // divert subsequent draw calls into oneshot_cmd.
    c->saved_cmd_buf = c->cmd_buf;
    c->cmd_buf = c->oneshot_cmd;
    vkResetCommandBuffer(c->oneshot_cmd, 0);
    VkCommandBufferBeginInfo bi;
    memset(&bi, 0, sizeof(bi));
    bi.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO;
    bi.flags = VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT;
    if (vkBeginCommandBuffer(c->oneshot_cmd, &bi) != VK_SUCCESS) {
        c->cmd_buf = c->saved_cmd_buf;
        c->saved_cmd_buf = VK_NULL_HANDLE;
        return -1;
    }
    return 0;
}

static int run_oneshot_end(VkCtx *c) {
    int rc = 0;
    if (vkEndCommandBuffer(c->oneshot_cmd) != VK_SUCCESS) {
        rc = -1;
    } else {
        vkResetFences(c->dev, 1, &c->oneshot_fence);
        VkSubmitInfo si;
        memset(&si, 0, sizeof(si));
        si.sType = VK_STRUCTURE_TYPE_SUBMIT_INFO;
        si.commandBufferCount = 1;
        si.pCommandBuffers = &c->oneshot_cmd;
        if (vkQueueSubmit(c->queue, 1, &si, c->oneshot_fence) != VK_SUCCESS ||
            vkWaitForFences(c->dev, 1, &c->oneshot_fence, VK_TRUE, UINT64_MAX) != VK_SUCCESS) {
            rc = -1;
        }
    }
    c->cmd_buf = c->saved_cmd_buf;
    c->saved_cmd_buf = VK_NULL_HANDLE;
    return rc;
}

static int create_staging_buf(VkCtx *c, VkDeviceSize size, VkBufferUsageFlags usage, VkBuffer *out_buf, VkDeviceMemory *out_mem) {
    VkBufferCreateInfo bci;
    memset(&bci, 0, sizeof(bci));
    bci.sType = VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO;
    bci.size = size;
    bci.usage = usage;
    bci.sharingMode = VK_SHARING_MODE_EXCLUSIVE;
    if (vkCreateBuffer(c->dev, &bci, NULL, out_buf) != VK_SUCCESS) return -1;

    VkMemoryRequirements mr;
    vkGetBufferMemoryRequirements(c->dev, *out_buf, &mr);
    uint32_t mt = find_mem_type(c, mr.memoryTypeBits, VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT);
    if (mt == UINT32_MAX) {
        vkDestroyBuffer(c->dev, *out_buf, NULL);
        return -1;
    }
    VkMemoryAllocateInfo mai;
    memset(&mai, 0, sizeof(mai));
    mai.sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO;
    mai.allocationSize = mr.size;
    mai.memoryTypeIndex = mt;
    if (vkAllocateMemory(c->dev, &mai, NULL, out_mem) != VK_SUCCESS) {
        vkDestroyBuffer(c->dev, *out_buf, NULL);
        return -1;
    }
    if (vkBindBufferMemory(c->dev, *out_buf, *out_mem, 0) != VK_SUCCESS) {
        vkFreeMemory(c->dev, *out_mem, NULL);
        vkDestroyBuffer(c->dev, *out_buf, NULL);
        return -1;
    }
    return 0;
}

static int ensure_upload_buf(VkCtx *c, VkDeviceSize needed) {
    if (needed == 0) return -1;
    if (c->up_buf && c->up_mem && c->up_mapped && c->up_cap >= needed) {
        return 0;
    }
    // Old staging memory may still be referenced by pending frame work.
    vk_wait_all_frames(c);
    if (c->dev) vkDeviceWaitIdle(c->dev);
    if (c->up_mapped && c->up_mem) {
        vkUnmapMemory(c->dev, c->up_mem);
        c->up_mapped = NULL;
    }
    if (c->up_mem) { vkFreeMemory(c->dev, c->up_mem, NULL); c->up_mem = VK_NULL_HANDLE; }
    if (c->up_buf) { vkDestroyBuffer(c->dev, c->up_buf, NULL); c->up_buf = VK_NULL_HANDLE; }
    c->up_cap = 0;
    if (create_staging_buf(c, needed, VK_BUFFER_USAGE_TRANSFER_SRC_BIT, &c->up_buf, &c->up_mem) != 0) {
        c->up_buf = VK_NULL_HANDLE;
        c->up_mem = VK_NULL_HANDLE;
        return -1;
    }
    if (vkMapMemory(c->dev, c->up_mem, 0, VK_WHOLE_SIZE, 0, &c->up_mapped) != VK_SUCCESS) {
        vkFreeMemory(c->dev, c->up_mem, NULL);
        vkDestroyBuffer(c->dev, c->up_buf, NULL);
        c->up_buf = VK_NULL_HANDLE;
        c->up_mem = VK_NULL_HANDLE;
        c->up_mapped = NULL;
        return -1;
    }
    c->up_cap = needed;
    return 0;
}

static void alloc_tex_cached_ds(VkCtx *c, VkTexSlot *t) {
    t->cached_ds = VK_NULL_HANDLE;
    if (!c->tex_desc_pool || !c->dsl_tex || !t->view || t->ycbcr_idx >= 0) return;
    VkDescriptorSetAllocateInfo ai;
    memset(&ai, 0, sizeof(ai));
    ai.sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO;
    ai.descriptorPool = c->tex_desc_pool;
    ai.descriptorSetCount = 1;
    ai.pSetLayouts = &c->dsl_tex;
    VkDescriptorSet ds = VK_NULL_HANDLE;
    if (vkAllocateDescriptorSets(c->dev, &ai, &ds) != VK_SUCCESS) return;
    VkDescriptorImageInfo ii = { c->linear_sampler, t->view, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL };
    VkWriteDescriptorSet wr;
    memset(&wr, 0, sizeof(wr));
    wr.sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET;
    wr.dstSet = ds;
    wr.dstBinding = 0;
    wr.descriptorCount = 1;
    wr.descriptorType = VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER;
    wr.pImageInfo = &ii;
    vkUpdateDescriptorSets(c->dev, 1, &wr, 0, NULL);
    t->cached_ds = ds;
}

static void copy_shm_rows_to_staging(uint8_t *dst, const uint8_t *pixels, uint32_t width, uint32_t height, uint32_t stride, uint32_t fourcc) {
    size_t row = (size_t)width * 4u;
    int force_opaque = (fourcc == DRM_FORMAT_XRGB8888 || fourcc == DRM_FORMAT_XBGR8888);
    if (!force_opaque && stride == row) {
        memcpy(dst, pixels, row * (size_t)height);
        return;
    }
    for (uint32_t y = 0; y < height; y++) {
        uint8_t *dst_row = dst + (size_t)y * row;
        memcpy(dst_row, pixels + (size_t)y * (size_t)stride, row);
        if (force_opaque) {
            for (uint32_t x = 0; x < width; x++) {
                dst_row[(size_t)x * 4u + 3u] = 255u;
            }
        }
    }
}

uint64_t vein_vk_upload_shm(uint64_t ctx_id, const uint8_t *pixels, uint32_t width, uint32_t height, uint32_t stride, uint32_t fourcc) {
    VkCtx *c = get_vk(ctx_id);
    if (!c || !pixels || width == 0u || height == 0u) return 0u;
    VkDeviceSize row_bytes = (VkDeviceSize)width * 4u;
    if ((VkDeviceSize)stride < row_bytes) return 0u;
    if ((VkDeviceSize)height > (VkDeviceSize)UINT64_MAX / row_bytes) return 0u;
    VkDeviceSize total = row_bytes * (VkDeviceSize)height;
    VkFormat fmt = fourcc_to_vk(fourcc);
    if (fmt == VK_FORMAT_UNDEFINED || fourcc_is_yuv(fourcc)) return 0u;

    uint32_t idx = MAX_VK_TEXS;
    for (uint32_t i = 0; i < MAX_VK_TEXS; i++) {
        if (!c->texs[i].in_use) { idx = i; break; }
    }
    if (idx >= MAX_VK_TEXS) return 0u;

    if (ensure_upload_buf(c, total) != 0) return 0u;
    copy_shm_rows_to_staging((uint8_t *)c->up_mapped, pixels, width, height, stride, fourcc);

    VkTexSlot *t = &c->texs[idx];
    uint32_t old_gen = t->gen;
    memset(t, 0, sizeof(*t));
    t->gen = old_gen;
    t->ycbcr_idx = -1;

    if (create_image_2d(c, width, height, fmt, VK_IMAGE_USAGE_SAMPLED_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT,
                        &t->image, &t->mem[0], &t->view) != 0) {
        return 0u;
    }
    t->mem_count = 1;

    int submit_ok = 0;
    if (run_oneshot_begin(c) == 0) {
        VkImageMemoryBarrier bar;
        memset(&bar, 0, sizeof(bar));
        bar.sType = VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER;
        bar.srcQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED;
        bar.dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED;
        bar.oldLayout = VK_IMAGE_LAYOUT_UNDEFINED;
        bar.newLayout = VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL;
        bar.image = t->image;
        bar.subresourceRange.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
        bar.subresourceRange.levelCount = 1;
        bar.subresourceRange.layerCount = 1;
        bar.dstAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT;
        vkCmdPipelineBarrier(c->cmd_buf, VK_PIPELINE_STAGE_TOP_OF_PIPE_BIT, VK_PIPELINE_STAGE_TRANSFER_BIT, 0, 0, NULL, 0, NULL, 1, &bar);

        VkBufferImageCopy reg;
        memset(&reg, 0, sizeof(reg));
        reg.imageSubresource.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
        reg.imageSubresource.layerCount = 1;
        reg.imageExtent.width = width;
        reg.imageExtent.height = height;
        reg.imageExtent.depth = 1;
        vkCmdCopyBufferToImage(c->cmd_buf, c->up_buf, t->image, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, 1, &reg);

        bar.oldLayout = VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL;
        bar.newLayout = VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL;
        bar.srcAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT;
        bar.dstAccessMask = VK_ACCESS_SHADER_READ_BIT;
        vkCmdPipelineBarrier(c->cmd_buf, VK_PIPELINE_STAGE_TRANSFER_BIT, VK_PIPELINE_STAGE_FRAGMENT_SHADER_BIT, 0, 0, NULL, 0, NULL, 1, &bar);
        if (run_oneshot_end(c) == 0) submit_ok = 1;
    }
    if (!submit_ok) {
        vkDeviceWaitIdle(c->dev);
        if (t->view) { vkDestroyImageView(c->dev, t->view, NULL); t->view = VK_NULL_HANDLE; }
        if (t->image) { vkDestroyImage(c->dev, t->image, NULL); t->image = VK_NULL_HANDLE; }
        if (t->mem[0]) { vkFreeMemory(c->dev, t->mem[0], NULL); t->mem[0] = VK_NULL_HANDLE; }
        t->mem_count = 0;
        return 0u;
    }

    t->dmabuf_fd = -1;
    t->has_dmabuf_fd = 0;
    t->is_dmabuf = 0;
    t->width = width;
    t->height = height;
    t->fourcc = fourcc;
    t->format = fmt;
    t->gen = (t->gen + 1u) ? (t->gen + 1u) : 1u;
    t->in_use = 1;
    alloc_tex_cached_ds(c, t);
    return vk_mk_h(t->gen, idx);
}

int32_t vein_vk_update_shm(uint64_t ctx_id, uint64_t tex_id, const uint8_t *pixels, uint32_t width, uint32_t height, uint32_t stride, uint32_t fourcc) {
    VkCtx *c = get_vk(ctx_id);
    VkTexSlot *t = get_tex(c, tex_id);
    if (!c || !t || !pixels || width == 0u || height == 0u) return -1;
    VkDeviceSize row_bytes = (VkDeviceSize)width * 4u;
    if ((VkDeviceSize)stride < row_bytes) return -1;
    if ((VkDeviceSize)height > (VkDeviceSize)UINT64_MAX / row_bytes) return -1;
    VkDeviceSize total = row_bytes * (VkDeviceSize)height;
    if (t->width != width || t->height != height || t->fourcc != fourcc || t->ycbcr_idx >= 0) return -1;

    vk_wait_all_frames(c);
    if (ensure_upload_buf(c, total) != 0) return -1;
    copy_shm_rows_to_staging((uint8_t *)c->up_mapped, pixels, width, height, stride, fourcc);

    if (run_oneshot_begin(c) != 0) return -1;
    VkImageMemoryBarrier bar;
    memset(&bar, 0, sizeof(bar));
    bar.sType = VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER;
    bar.srcQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED;
    bar.dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED;
    bar.oldLayout = VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL;
    bar.newLayout = VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL;
    bar.image = t->image;
    bar.subresourceRange.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
    bar.subresourceRange.levelCount = 1;
    bar.subresourceRange.layerCount = 1;
    bar.srcAccessMask = VK_ACCESS_SHADER_READ_BIT;
    bar.dstAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT;
    vkCmdPipelineBarrier(c->cmd_buf, VK_PIPELINE_STAGE_FRAGMENT_SHADER_BIT, VK_PIPELINE_STAGE_TRANSFER_BIT, 0, 0, NULL, 0, NULL, 1, &bar);

    VkBufferImageCopy reg;
    memset(&reg, 0, sizeof(reg));
    reg.imageSubresource.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
    reg.imageSubresource.layerCount = 1;
    reg.imageExtent.width = width;
    reg.imageExtent.height = height;
    reg.imageExtent.depth = 1;
    vkCmdCopyBufferToImage(c->cmd_buf, c->up_buf, t->image, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, 1, &reg);

    bar.oldLayout = VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL;
    bar.newLayout = VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL;
    bar.srcAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT;
    bar.dstAccessMask = VK_ACCESS_SHADER_READ_BIT;
    vkCmdPipelineBarrier(c->cmd_buf, VK_PIPELINE_STAGE_TRANSFER_BIT, VK_PIPELINE_STAGE_FRAGMENT_SHADER_BIT, 0, 0, NULL, 0, NULL, 1, &bar);
    if (run_oneshot_end(c) != 0) return -1;
    return 0;
}

uint64_t vein_vk_import_dmabuf(uint64_t ctx_id, const VeinVkDmabuf *desc) {
    VkCtx *c = get_vk(ctx_id);
    if (!c || !desc || !c->has_dmabuf_import || !c->has_drm_modifier || !c->p_vkGetMemoryFdPropertiesKHR) {
        return 0u;
    }
    if (desc->num_planes == 0u || desc->num_planes > VEIN_VK_MAX_PLANES || desc->width == 0u || desc->height == 0u) {
        return 0u;
    }
    VkFormat fmt = fourcc_to_vk(desc->fourcc);
    if (fmt == VK_FORMAT_UNDEFINED) return 0u;

    for (uint32_t p = 0; p < desc->num_planes; p++) {
        if (desc->fds[p] < 0 || desc->strides[p] == 0u) return 0u;
        if (desc->modifiers[p] != desc->modifiers[0]) return 0u;
    }

    VkDrmFormatModifierPropertiesEXT mod_props;
    memset(&mod_props, 0, sizeof(mod_props));
    if (!find_drm_modifier_props(c, fmt, desc->modifiers[0], &mod_props)) return 0u;
    if (mod_props.drmFormatModifierPlaneCount != desc->num_planes) return 0u;
    VkFormatFeatureFlags mod_features = mod_props.drmFormatModifierTilingFeatures;
    if (!(mod_features & VK_FORMAT_FEATURE_SAMPLED_IMAGE_BIT)) return 0u;

    int is_yuv = fourcc_is_yuv(desc->fourcc);
    int ycbcr_idx = -1;
    if (is_yuv) {
        if (!c->has_ycbcr) return 0u;
        VkChromaLocation sx = VK_CHROMA_LOCATION_COSITED_EVEN;
        VkChromaLocation sy = VK_CHROMA_LOCATION_COSITED_EVEN;
        resolve_ycbcr_siting_xy(desc->ycbcr_siting, &sx, &sy);
        if ((sx == VK_CHROMA_LOCATION_MIDPOINT && !(mod_features & VK_FORMAT_FEATURE_MIDPOINT_CHROMA_SAMPLES_BIT)) ||
            (sy == VK_CHROMA_LOCATION_MIDPOINT && !(mod_features & VK_FORMAT_FEATURE_MIDPOINT_CHROMA_SAMPLES_BIT)) ||
            (sx == VK_CHROMA_LOCATION_COSITED_EVEN && !(mod_features & VK_FORMAT_FEATURE_COSITED_CHROMA_SAMPLES_BIT)) ||
            (sy == VK_CHROMA_LOCATION_COSITED_EVEN && !(mod_features & VK_FORMAT_FEATURE_COSITED_CHROMA_SAMPLES_BIT))) {
            return 0u;
        }
        ycbcr_idx = get_or_create_ycbcr_entry(
            c, fmt, mod_features, fourcc_swaps_chroma(desc->fourcc),
            resolve_ycbcr_model(desc->ycbcr_matrix, desc->height),
            resolve_ycbcr_range(desc->ycbcr_range),
            sx,
            sy
        );
        if (ycbcr_idx < 0) return 0u;
    }

    // Compare (st_dev, st_ino) across planes to detect disjoint multi-FD DMA-BUFs.
    int disjoint = 0;
    if (desc->num_planes > 1u) {
        struct stat st0;
        if (fstat(desc->fds[0], &st0) != 0) return 0u;
        for (uint32_t p = 1; p < desc->num_planes; p++) {
            struct stat stp;
            if (fstat(desc->fds[p], &stp) != 0) return 0u;
            if (stp.st_dev != st0.st_dev || stp.st_ino != st0.st_ino) {
                disjoint = 1;
                break;
            }
        }
    }
    if (disjoint && desc->num_planes > 3u) {
        return 0u;
    }

    uint32_t idx = MAX_VK_TEXS;
    for (uint32_t i = 0; i < MAX_VK_TEXS; i++) {
        if (!c->texs[i].in_use) { idx = i; break; }
    }
    if (idx >= MAX_VK_TEXS) return 0u;

    VkSubresourceLayout layouts[VEIN_VK_MAX_PLANES];
    memset(layouts, 0, sizeof(layouts));
    for (uint32_t p = 0; p < desc->num_planes; p++) {
        layouts[p].offset = desc->offsets[p];
        layouts[p].rowPitch = desc->strides[p];
    }

    VkImageDrmFormatModifierExplicitCreateInfoEXT mod_ci;
    memset(&mod_ci, 0, sizeof(mod_ci));
    mod_ci.sType = VK_STRUCTURE_TYPE_IMAGE_DRM_FORMAT_MODIFIER_EXPLICIT_CREATE_INFO_EXT;
    mod_ci.drmFormatModifier = desc->modifiers[0];
    mod_ci.drmFormatModifierPlaneCount = desc->num_planes;
    mod_ci.pPlaneLayouts = layouts;

    VkExternalMemoryImageCreateInfo ext_ci;
    memset(&ext_ci, 0, sizeof(ext_ci));
    ext_ci.sType = VK_STRUCTURE_TYPE_EXTERNAL_MEMORY_IMAGE_CREATE_INFO;
    ext_ci.pNext = &mod_ci;
    ext_ci.handleTypes = VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT;

    VkImageCreateInfo ici;
    memset(&ici, 0, sizeof(ici));
    ici.sType = VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO;
    ici.pNext = &ext_ci;
    if (disjoint) {
        ici.flags = VK_IMAGE_CREATE_DISJOINT_BIT;
    }
    ici.imageType = VK_IMAGE_TYPE_2D;
    ici.format = fmt;
    ici.extent.width = desc->width;
    ici.extent.height = desc->height;
    ici.extent.depth = 1;
    ici.mipLevels = 1;
    ici.arrayLayers = 1;
    ici.samples = VK_SAMPLE_COUNT_1_BIT;
    ici.tiling = VK_IMAGE_TILING_DRM_FORMAT_MODIFIER_EXT;
    ici.usage = VK_IMAGE_USAGE_SAMPLED_BIT;
    ici.sharingMode = VK_SHARING_MODE_EXCLUSIVE;
    ici.initialLayout = VK_IMAGE_LAYOUT_UNDEFINED;

    VkImage img = VK_NULL_HANDLE;
    if (vkCreateImage(c->dev, &ici, NULL, &img) != VK_SUCCESS) return 0u;

    VkDeviceMemory mems[VEIN_VK_MAX_PLANES];
    memset(mems, 0, sizeof(mems));
    uint32_t mem_count = 0u;

    if (disjoint) {
        static const VkImageAspectFlagBits k_plane_aspects[3] = {
            VK_IMAGE_ASPECT_PLANE_0_BIT,
            VK_IMAGE_ASPECT_PLANE_1_BIT,
            VK_IMAGE_ASPECT_PLANE_2_BIT,
        };
        VkBindImagePlaneMemoryInfo plane_binds[3];
        VkBindImageMemoryInfo bind_infos[3];
        memset(plane_binds, 0, sizeof(plane_binds));
        memset(bind_infos, 0, sizeof(bind_infos));

        for (uint32_t p = 0; p < desc->num_planes; p++) {
            int dup_fd = fcntl(desc->fds[p], F_DUPFD_CLOEXEC, 3);
            if (dup_fd < 0) {
                for (uint32_t m = 0; m < mem_count; m++) vkFreeMemory(c->dev, mems[m], NULL);
                vkDestroyImage(c->dev, img, NULL);
                return 0u;
            }
            VkMemoryFdPropertiesKHR fd_props;
            memset(&fd_props, 0, sizeof(fd_props));
            fd_props.sType = VK_STRUCTURE_TYPE_MEMORY_FD_PROPERTIES_KHR;
            if (c->p_vkGetMemoryFdPropertiesKHR(c->dev, VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT, dup_fd, &fd_props) != VK_SUCCESS) {
                close(dup_fd);
                for (uint32_t m = 0; m < mem_count; m++) vkFreeMemory(c->dev, mems[m], NULL);
                vkDestroyImage(c->dev, img, NULL);
                return 0u;
            }
            VkImagePlaneMemoryRequirementsInfo plane_req;
            memset(&plane_req, 0, sizeof(plane_req));
            plane_req.sType = VK_STRUCTURE_TYPE_IMAGE_PLANE_MEMORY_REQUIREMENTS_INFO;
            plane_req.planeAspect = k_plane_aspects[p];
            VkImageMemoryRequirementsInfo2 req2;
            memset(&req2, 0, sizeof(req2));
            req2.sType = VK_STRUCTURE_TYPE_IMAGE_MEMORY_REQUIREMENTS_INFO_2;
            req2.pNext = &plane_req;
            req2.image = img;
            VkMemoryDedicatedRequirements ded_reqs;
            memset(&ded_reqs, 0, sizeof(ded_reqs));
            ded_reqs.sType = VK_STRUCTURE_TYPE_MEMORY_DEDICATED_REQUIREMENTS;
            VkMemoryRequirements2 mr2;
            memset(&mr2, 0, sizeof(mr2));
            mr2.sType = VK_STRUCTURE_TYPE_MEMORY_REQUIREMENTS_2;
            mr2.pNext = &ded_reqs;
            vkGetImageMemoryRequirements2(c->dev, &req2, &mr2);

            uint32_t mt = find_mem_type(c, mr2.memoryRequirements.memoryTypeBits & fd_props.memoryTypeBits, 0);
            if (mt == UINT32_MAX) {
                close(dup_fd);
                for (uint32_t m = 0; m < mem_count; m++) vkFreeMemory(c->dev, mems[m], NULL);
                vkDestroyImage(c->dev, img, NULL);
                return 0u;
            }
            VkMemoryDedicatedAllocateInfo ded;
            memset(&ded, 0, sizeof(ded));
            ded.sType = VK_STRUCTURE_TYPE_MEMORY_DEDICATED_ALLOCATE_INFO;
            ded.image = img;

            VkImportMemoryFdInfoKHR imp;
            memset(&imp, 0, sizeof(imp));
            imp.sType = VK_STRUCTURE_TYPE_IMPORT_MEMORY_FD_INFO_KHR;
            imp.pNext = (ded_reqs.requiresDedicatedAllocation == VK_TRUE) ? &ded : NULL;
            imp.handleType = VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT;
            imp.fd = dup_fd;
            VkMemoryAllocateInfo mai;
            memset(&mai, 0, sizeof(mai));
            mai.sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO;
            mai.pNext = &imp;
            mai.allocationSize = mr2.memoryRequirements.size;
            mai.memoryTypeIndex = mt;
            if (vkAllocateMemory(c->dev, &mai, NULL, &mems[p]) != VK_SUCCESS) {
                close(dup_fd);
                for (uint32_t m = 0; m < mem_count; m++) vkFreeMemory(c->dev, mems[m], NULL);
                vkDestroyImage(c->dev, img, NULL);
                return 0u;
            }
            // Per Vulkan spec, successful vkAllocateMemory with VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT
            // takes ownership of dup_fd; never close(dup_fd) after success.
            mem_count++;
            plane_binds[p].sType = VK_STRUCTURE_TYPE_BIND_IMAGE_PLANE_MEMORY_INFO;
            plane_binds[p].planeAspect = k_plane_aspects[p];
            bind_infos[p].sType = VK_STRUCTURE_TYPE_BIND_IMAGE_MEMORY_INFO;
            bind_infos[p].pNext = &plane_binds[p];
            bind_infos[p].image = img;
            bind_infos[p].memory = mems[p];
            bind_infos[p].memoryOffset = 0;
        }
        if (vkBindImageMemory2(c->dev, desc->num_planes, bind_infos) != VK_SUCCESS) {
            for (uint32_t m = 0; m < mem_count; m++) vkFreeMemory(c->dev, mems[m], NULL);
            vkDestroyImage(c->dev, img, NULL);
            return 0u;
        }
    } else {
        int dup_fd = fcntl(desc->fds[0], F_DUPFD_CLOEXEC, 3);
        if (dup_fd < 0) {
            vkDestroyImage(c->dev, img, NULL);
            return 0u;
        }

        VkMemoryFdPropertiesKHR fd_props;
        memset(&fd_props, 0, sizeof(fd_props));
        fd_props.sType = VK_STRUCTURE_TYPE_MEMORY_FD_PROPERTIES_KHR;
        if (c->p_vkGetMemoryFdPropertiesKHR(c->dev, VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT, dup_fd, &fd_props) != VK_SUCCESS) {
            close(dup_fd);
            vkDestroyImage(c->dev, img, NULL);
            return 0u;
        }

        VkMemoryDedicatedRequirements ded_reqs;
        memset(&ded_reqs, 0, sizeof(ded_reqs));
        ded_reqs.sType = VK_STRUCTURE_TYPE_MEMORY_DEDICATED_REQUIREMENTS;
        VkImageMemoryRequirementsInfo2 req2;
        memset(&req2, 0, sizeof(req2));
        req2.sType = VK_STRUCTURE_TYPE_IMAGE_MEMORY_REQUIREMENTS_INFO_2;
        req2.image = img;
        VkMemoryRequirements2 mr2;
        memset(&mr2, 0, sizeof(mr2));
        mr2.sType = VK_STRUCTURE_TYPE_MEMORY_REQUIREMENTS_2;
        mr2.pNext = &ded_reqs;
        vkGetImageMemoryRequirements2(c->dev, &req2, &mr2);
        uint32_t mt = find_mem_type(c, mr2.memoryRequirements.memoryTypeBits & fd_props.memoryTypeBits, 0);
        if (mt == UINT32_MAX) {
            close(dup_fd);
            vkDestroyImage(c->dev, img, NULL);
            return 0u;
        }

        VkMemoryDedicatedAllocateInfo ded;
        memset(&ded, 0, sizeof(ded));
        ded.sType = VK_STRUCTURE_TYPE_MEMORY_DEDICATED_ALLOCATE_INFO;
        ded.image = img;

        VkImportMemoryFdInfoKHR imp;
        memset(&imp, 0, sizeof(imp));
        imp.sType = VK_STRUCTURE_TYPE_IMPORT_MEMORY_FD_INFO_KHR;
        imp.pNext = (ded_reqs.requiresDedicatedAllocation || ded_reqs.prefersDedicatedAllocation) ? &ded : NULL;
        imp.handleType = VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT;
        imp.fd = dup_fd;

        VkMemoryAllocateInfo mai;
        memset(&mai, 0, sizeof(mai));
        mai.sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO;
        mai.pNext = &imp;
        mai.allocationSize = mr2.memoryRequirements.size;
        mai.memoryTypeIndex = mt;

        if (vkAllocateMemory(c->dev, &mai, NULL, &mems[0]) != VK_SUCCESS) {
            close(dup_fd);
            vkDestroyImage(c->dev, img, NULL);
            return 0u;
        }
        // Per Vulkan spec, successful vkAllocateMemory takes ownership of dup_fd.
        mem_count = 1u;
        if (vkBindImageMemory(c->dev, img, mems[0], 0) != VK_SUCCESS) {
            vkFreeMemory(c->dev, mems[0], NULL);
            vkDestroyImage(c->dev, img, NULL);
            return 0u;
        }
    }

    VkSamplerYcbcrConversionInfo conv_info;
    memset(&conv_info, 0, sizeof(conv_info));
    conv_info.sType = VK_STRUCTURE_TYPE_SAMPLER_YCBCR_CONVERSION_INFO;
    if (ycbcr_idx >= 0) {
        conv_info.conversion = c->ycbcr_cache[ycbcr_idx].conv;
    }

    VkImageViewCreateInfo ivci;
    memset(&ivci, 0, sizeof(ivci));
    ivci.sType = VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO;
    ivci.pNext = (ycbcr_idx >= 0) ? &conv_info : NULL;
    ivci.image = img;
    ivci.viewType = VK_IMAGE_VIEW_TYPE_2D;
    ivci.format = fmt;
    if (ycbcr_idx < 0 && (desc->fourcc == DRM_FORMAT_XRGB8888 || desc->fourcc == DRM_FORMAT_XBGR8888 ||
                          desc->fourcc == DRM_FORMAT_XRGB2101010 || desc->fourcc == DRM_FORMAT_XBGR2101010 ||
                          desc->fourcc == DRM_FORMAT_XBGR16161616F)) {
        ivci.components.a = VK_COMPONENT_SWIZZLE_ONE;
    }
    ivci.subresourceRange.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
    ivci.subresourceRange.levelCount = 1;
    ivci.subresourceRange.layerCount = 1;
    VkImageView view = VK_NULL_HANDLE;
    if (vkCreateImageView(c->dev, &ivci, NULL, &view) != VK_SUCCESS) {
        for (uint32_t m = 0; m < mem_count; m++) vkFreeMemory(c->dev, mems[m], NULL);
        vkDestroyImage(c->dev, img, NULL);
        return 0u;
    }

    // Keep a CLOEXEC dup of the plane-0 DMA-BUF fd for per-frame implicit dma_resv
    // synchronization (DMA_BUF_IOCTL_EXPORT_SYNC_FILE wait before sampling and
    // DMA_BUF_IOCTL_IMPORT_SYNC_FILE read fence on submit). External DMA-BUFs stay in
    // VK_IMAGE_LAYOUT_GENERAL owned by VK_QUEUE_FAMILY_EXTERNAL between frames; each
    // frame acquires GENERAL -> SHADER_READ_ONLY_OPTIMAL before sampling and releases back
    // to GENERAL after the render pass so RDNA3 L2/DCC caches stay coherent without
    // discarding DCC metadata via UNDEFINED.
    int sync_dmabuf_fd = fcntl(desc->fds[0], F_DUPFD_CLOEXEC, 3);

    VkTexSlot *t = &c->texs[idx];
    uint32_t old_gen = t->gen;
    memset(t, 0, sizeof(*t));
    t->image = img;
    for (uint32_t m = 0; m < mem_count; m++) {
        t->mem[m] = mems[m];
    }
    t->mem_count = mem_count;
    t->view = view;
    t->dmabuf_fd = sync_dmabuf_fd;
    t->is_dmabuf = 1u;
    t->has_dmabuf_fd = (sync_dmabuf_fd >= 0) ? 1u : 0u;
    t->width = desc->width;
    t->height = desc->height;
    t->fourcc = desc->fourcc;
    t->format = fmt;
    t->ycbcr_idx = ycbcr_idx;
    t->gen = (old_gen + 1u) ? (old_gen + 1u) : 1u;
    t->in_use = 1;
    alloc_tex_cached_ds(c, t);
    return vk_mk_h(t->gen, idx);
}

void vein_vk_destroy_texture(uint64_t ctx_id, uint64_t tex_id) {
    VkCtx *c = get_vk(ctx_id);
    if (!c) return;
    VkTexSlot *t = get_tex(c, tex_id);
    if (!t) return;
    if (c->in_frame) {
        // Already recorded commands may reference image/view/cached_ds; keep the
        // handles (and slot lookup) alive until after submit/wait.
        t->pending_destroy = 1;
        return;
    }
    vk_wait_all_frames(c);
    vk_flush_deferred_destroy(c);
    vk_free_texture_slot(c, t);
}

int32_t vein_vk_upload_lut(uint64_t ctx_id, uint32_t size, const float *rgba_data, size_t float_count) {
    VkCtx *c = get_vk(ctx_id);
    if (!c || c->in_frame || !rgba_data || size < 2u || size > 65u) return -1;
    size_t samples = (size_t)size * (size_t)size * (size_t)size;
    if (float_count < samples * 4u) return -1;

    size_t bytes = samples * 8u; // R16G16B16A16_SFLOAT
    VkBuffer sb = VK_NULL_HANDLE;
    VkDeviceMemory sm = VK_NULL_HANDLE;
    VkImage new_img = VK_NULL_HANDLE;
    VkDeviceMemory new_mem = VK_NULL_HANDLE;
    VkImageView new_view = VK_NULL_HANDLE;
    if (create_staging_buf(c, (VkDeviceSize)bytes, VK_BUFFER_USAGE_TRANSFER_SRC_BIT, &sb, &sm) != 0) return -1;

    void *mapped = NULL;
    if (vkMapMemory(c->dev, sm, 0, (VkDeviceSize)bytes, 0, &mapped) != VK_SUCCESS) goto fail;
    uint16_t *dst = (uint16_t *)mapped;
    for (size_t i = 0; i < samples * 4u; i++) {
        dst[i] = f32_to_f16(rgba_data[i]);
    }
    vkUnmapMemory(c->dev, sm);

    VkImageCreateInfo ici;
    memset(&ici, 0, sizeof(ici));
    ici.sType = VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO;
    ici.imageType = VK_IMAGE_TYPE_3D;
    ici.format = VK_FORMAT_R16G16B16A16_SFLOAT;
    ici.extent.width = size;
    ici.extent.height = size;
    ici.extent.depth = size;
    ici.mipLevels = 1;
    ici.arrayLayers = 1;
    ici.samples = VK_SAMPLE_COUNT_1_BIT;
    ici.tiling = VK_IMAGE_TILING_OPTIMAL;
    ici.usage = VK_IMAGE_USAGE_SAMPLED_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT;
    ici.sharingMode = VK_SHARING_MODE_EXCLUSIVE;
    ici.initialLayout = VK_IMAGE_LAYOUT_UNDEFINED;
    if (vkCreateImage(c->dev, &ici, NULL, &new_img) != VK_SUCCESS) goto fail;

    VkMemoryRequirements mr;
    vkGetImageMemoryRequirements(c->dev, new_img, &mr);
    uint32_t mt = find_mem_type(c, mr.memoryTypeBits, VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT);
    VkMemoryAllocateInfo mai;
    memset(&mai, 0, sizeof(mai));
    mai.sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO;
    mai.allocationSize = mr.size;
    mai.memoryTypeIndex = mt;
    if (mt == UINT32_MAX || vkAllocateMemory(c->dev, &mai, NULL, &new_mem) != VK_SUCCESS) goto fail;
    if (vkBindImageMemory(c->dev, new_img, new_mem, 0) != VK_SUCCESS) goto fail;

    VkImageViewCreateInfo ivci;
    memset(&ivci, 0, sizeof(ivci));
    ivci.sType = VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO;
    ivci.image = new_img;
    ivci.viewType = VK_IMAGE_VIEW_TYPE_3D;
    ivci.format = VK_FORMAT_R16G16B16A16_SFLOAT;
    ivci.subresourceRange.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
    ivci.subresourceRange.levelCount = 1;
    ivci.subresourceRange.layerCount = 1;
    if (vkCreateImageView(c->dev, &ivci, NULL, &new_view) != VK_SUCCESS) goto fail;

    if (run_oneshot_begin(c) != 0) goto fail;
    {
        VkImageMemoryBarrier bar;
        memset(&bar, 0, sizeof(bar));
        bar.sType = VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER;
        bar.srcQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED;
        bar.dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED;
        bar.oldLayout = VK_IMAGE_LAYOUT_UNDEFINED;
        bar.newLayout = VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL;
        bar.image = new_img;
        bar.subresourceRange.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
        bar.subresourceRange.levelCount = 1;
        bar.subresourceRange.layerCount = 1;
        bar.dstAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT;
        vkCmdPipelineBarrier(c->cmd_buf, VK_PIPELINE_STAGE_TOP_OF_PIPE_BIT, VK_PIPELINE_STAGE_TRANSFER_BIT, 0, 0, NULL, 0, NULL, 1, &bar);

        VkBufferImageCopy reg;
        memset(&reg, 0, sizeof(reg));
        reg.imageSubresource.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
        reg.imageSubresource.layerCount = 1;
        reg.imageExtent.width = size;
        reg.imageExtent.height = size;
        reg.imageExtent.depth = size;
        vkCmdCopyBufferToImage(c->cmd_buf, sb, new_img, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, 1, &reg);

        bar.oldLayout = VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL;
        bar.newLayout = VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL;
        bar.srcAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT;
        bar.dstAccessMask = VK_ACCESS_SHADER_READ_BIT;
        vkCmdPipelineBarrier(c->cmd_buf, VK_PIPELINE_STAGE_TRANSFER_BIT, VK_PIPELINE_STAGE_FRAGMENT_SHADER_BIT, 0, 0, NULL, 0, NULL, 1, &bar);
    }
    if (run_oneshot_end(c) != 0) goto fail;

    vkFreeMemory(c->dev, sm, NULL);
    vkDestroyBuffer(c->dev, sb, NULL);

    VkImageView old_view = c->lut_view;
    VkImage old_img = c->lut_image;
    VkDeviceMemory old_mem = c->lut_mem;

    c->lut_image = new_img;
    c->lut_mem = new_mem;
    c->lut_view = new_view;
    c->lut_size = size;
    c->has_lut = 1;

    // Retire the previous LUT only after the new one is uploaded and swapped in.
    if (old_view || old_img || old_mem) {
        if (c->dev != VK_NULL_HANDLE) vkDeviceWaitIdle(c->dev);
        if (old_view) vkDestroyImageView(c->dev, old_view, NULL);
        if (old_img) vkDestroyImage(c->dev, old_img, NULL);
        if (old_mem) vkFreeMemory(c->dev, old_mem, NULL);
    }
    return 0;

fail:
    if (new_view) vkDestroyImageView(c->dev, new_view, NULL);
    if (new_img) vkDestroyImage(c->dev, new_img, NULL);
    if (new_mem) vkFreeMemory(c->dev, new_mem, NULL);
    if (sm) vkFreeMemory(c->dev, sm, NULL);
    if (sb) vkDestroyBuffer(c->dev, sb, NULL);
    return -1;
}

void vein_vk_clear_lut(uint64_t ctx_id) {
    VkCtx *c = get_vk(ctx_id);
    if (!c) return;
    if (c->in_frame) {
        // LUT view may be referenced by descriptors recorded in the open command
        // buffer; reject the clear so active frame descriptors stay valid.
        return;
    }
    vk_clear_lut_ctx(c);
}

int32_t vein_vk_has_lut(uint64_t ctx_id) {
    VkCtx *c = get_vk(ctx_id);
    return (c && c->has_lut) ? 1 : 0;
}

static void set_vp_sc(VkCtx *c, int32_t w, int32_t h) {
    VkViewport vp;
    vp.x = 0.0f;
    vp.y = 0.0f;
    vp.width = (float)w;
    vp.height = (float)h;
    vp.minDepth = 0.0f;
    vp.maxDepth = 1.0f;
    vkCmdSetViewport(c->cmd_buf, 0, 1, &vp);

    VkRect2D sc;
    sc.offset.x = 0;
    sc.offset.y = 0;
    sc.extent.width = (uint32_t)w;
    sc.extent.height = (uint32_t)h;
    vkCmdSetScissor(c->cmd_buf, 0, 1, &sc);
}

int32_t vein_vk_begin_frame(uint64_t ctx_id, uint64_t target_id, float r, float g, float b, float a) {
    VkCtx *c = get_vk(ctx_id);
    VkTargetSlot *t = get_target(c, target_id);
    if (!c || !t || c->in_frame) return -1;
    vk_flush_deferred_destroy(c);
    t = get_target(c, target_id);
    if (!t) return -1;

    if (t->has_last_frame && t->last_frame_slot < VK_FRAME_SLOTS) {
        uint32_t prev_s = t->last_frame_slot;
        if (c->frame_pending[prev_s] && c->frame_fences[prev_s]) {
            vkWaitForFences(c->dev, 1, &c->frame_fences[prev_s], VK_TRUE, UINT64_MAX);
            c->frame_pending[prev_s] = 0;
        }
    }
    uint32_t s = c->frame_cursor;
    c->frame_cursor = (s + 1u) % VK_FRAME_SLOTS;
    if (c->frame_pending[s] && c->frame_fences[s]) {
        vkWaitForFences(c->dev, 1, &c->frame_fences[s], VK_TRUE, UINT64_MAX);
        c->frame_pending[s] = 0;
    }
    c->active_frame_slot = s;
    c->frame_dmabuf_count[s] = 0u;
    c->cmd_buf = c->frame_cmds[s];
    c->desc_pool = c->frame_desc_pools[s];
    if (c->frame_desc_dirty[s]) {
        vkResetDescriptorPool(c->dev, c->desc_pool, 0);
        c->frame_desc_dirty[s] = 0;
    }
    vkResetCommandBuffer(c->cmd_buf, 0);
    VkCommandBufferBeginInfo bi;
    memset(&bi, 0, sizeof(bi));
    bi.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO;
    bi.flags = VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT;
    if (vkBeginCommandBuffer(c->cmd_buf, &bi) != VK_SUCCESS) return -1;

    VkClearValue cv;
    cv.color.float32[0] = r;
    cv.color.float32[1] = g;
    cv.color.float32[2] = b;
    cv.color.float32[3] = a;

    VkRenderPassBeginInfo rpbi;
    memset(&rpbi, 0, sizeof(rpbi));
    rpbi.sType = VK_STRUCTURE_TYPE_RENDER_PASS_BEGIN_INFO;
    rpbi.renderPass = c->rp_clear[t->fmt_idx];
    rpbi.framebuffer = t->fb;
    rpbi.renderArea.extent.width = (uint32_t)t->width;
    rpbi.renderArea.extent.height = (uint32_t)t->height;
    rpbi.clearValueCount = 1;
    rpbi.pClearValues = &cv;

    vkCmdBeginRenderPass(c->cmd_buf, &rpbi, VK_SUBPASS_CONTENTS_INLINE);
    set_vp_sc(c, t->width, t->height);
    t->current_layout = VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL;
    c->active_target = target_id;
    c->active_fmt_idx = t->fmt_idx;
    c->in_frame = 1;
    return 0;
}

int32_t vein_vk_draw_solid(uint64_t ctx_id, const VeinVkPush *push) {
    VkCtx *c = get_vk(ctx_id);
    if (!c || !push || !c->in_frame) return -1;

    VkPipeline pipe_solid = c->pipe_solid[c->active_fmt_idx];
    VkPipeline pipe_solid_lut = c->pipe_solid_lut[c->active_fmt_idx];
    if (!pipe_solid) return -1;

    if (c->has_lut && pipe_solid_lut) {
        VkDescriptorSet ds = VK_NULL_HANDLE;
        VkDescriptorSetAllocateInfo ai;
        memset(&ai, 0, sizeof(ai));
        ai.sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO;
        ai.descriptorPool = c->desc_pool;
        ai.descriptorSetCount = 1;
        ai.pSetLayouts = &c->dsl_solid_lut;
        if (vkAllocateDescriptorSets(c->dev, &ai, &ds) != VK_SUCCESS) return -1;
        c->frame_desc_dirty[c->active_frame_slot] = 1;

        VkDescriptorImageInfo ii = { c->linear_sampler, c->lut_view, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL };
        VkWriteDescriptorSet wr;
        memset(&wr, 0, sizeof(wr));
        wr.sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET;
        wr.dstSet = ds;
        wr.dstBinding = 1;
        wr.descriptorCount = 1;
        wr.descriptorType = VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER;
        wr.pImageInfo = &ii;
        vkUpdateDescriptorSets(c->dev, 1, &wr, 0, NULL);

        vkCmdBindPipeline(c->cmd_buf, VK_PIPELINE_BIND_POINT_GRAPHICS, pipe_solid_lut);
        vkCmdBindDescriptorSets(c->cmd_buf, VK_PIPELINE_BIND_POINT_GRAPHICS, c->pl_solid_lut, 0, 1, &ds, 0, NULL);
        vkCmdPushConstants(c->cmd_buf, c->pl_solid_lut, VK_SHADER_STAGE_VERTEX_BIT | VK_SHADER_STAGE_FRAGMENT_BIT, 0, sizeof(VeinVkPush), push);
    } else {
        vkCmdBindPipeline(c->cmd_buf, VK_PIPELINE_BIND_POINT_GRAPHICS, pipe_solid);
        vkCmdPushConstants(c->cmd_buf, c->pl_solid, VK_SHADER_STAGE_VERTEX_BIT | VK_SHADER_STAGE_FRAGMENT_BIT, 0, sizeof(VeinVkPush), push);
    }
    vkCmdDraw(c->cmd_buf, 4, 1, 0, 0);
    return 0;
}

int32_t vein_vk_draw_texture(uint64_t ctx_id, uint64_t tex_id, const VeinVkPush *push) {
    VkCtx *c = get_vk(ctx_id);
    VkTexSlot *tex = get_tex(c, tex_id);
    if (!c || !tex || !push || !c->in_frame) return -1;

    if (tex->is_dmabuf) {
        uint32_t tidx = (uint32_t)(tex - c->texs);
        uint32_t s = c->active_frame_slot;
        int dup_seen = 0;
        for (uint32_t di = 0; di < c->frame_dmabuf_count[s]; di++) {
            if (c->frame_dmabuf_idxs[s][di] == tidx) { dup_seen = 1; break; }
        }
        if (!dup_seen && c->frame_dmabuf_count[s] < VK_MAX_FRAME_DMABUFS) {
            c->frame_dmabuf_idxs[s][c->frame_dmabuf_count[s]++] = tidx;
        }
    }

    VkPipeline pipe_tex = c->pipe_tex[c->active_fmt_idx];
    VkPipeline pipe_tex_lut = c->pipe_tex_lut[c->active_fmt_idx];

    VkDescriptorSet ds = VK_NULL_HANDLE;
    VkDescriptorSetAllocateInfo ai;
    memset(&ai, 0, sizeof(ai));
    ai.sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO;
    ai.descriptorPool = c->desc_pool;
    ai.descriptorSetCount = 1;

    if (tex->ycbcr_idx >= 0) {
        VkYcbcrEntry *e = &c->ycbcr_cache[tex->ycbcr_idx];
        VkPipeline ypipe_lut = e->pipe_lut[c->active_fmt_idx];
        if (c->has_lut && c->lut_view && ypipe_lut && e->dsl_lut && e->pl_lut) {
            ai.pSetLayouts = &e->dsl_lut;
            if (vkAllocateDescriptorSets(c->dev, &ai, &ds) != VK_SUCCESS) return -1;
            c->frame_desc_dirty[c->active_frame_slot] = 1;
            VkDescriptorImageInfo ii0 = { VK_NULL_HANDLE, tex->view, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL };
            VkDescriptorImageInfo ii1 = { c->linear_sampler, c->lut_view, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL };
            VkWriteDescriptorSet wr[2];
            memset(wr, 0, sizeof(wr));
            wr[0].sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET;
            wr[0].dstSet = ds;
            wr[0].dstBinding = 0;
            wr[0].descriptorCount = 1;
            wr[0].descriptorType = VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER;
            wr[0].pImageInfo = &ii0;
            wr[1].sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET;
            wr[1].dstSet = ds;
            wr[1].dstBinding = 1;
            wr[1].descriptorCount = 1;
            wr[1].descriptorType = VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER;
            wr[1].pImageInfo = &ii1;
            vkUpdateDescriptorSets(c->dev, 2, wr, 0, NULL);

            vkCmdBindPipeline(c->cmd_buf, VK_PIPELINE_BIND_POINT_GRAPHICS, ypipe_lut);
            vkCmdBindDescriptorSets(c->cmd_buf, VK_PIPELINE_BIND_POINT_GRAPHICS, e->pl_lut, 0, 1, &ds, 0, NULL);
            vkCmdPushConstants(c->cmd_buf, e->pl_lut, VK_SHADER_STAGE_VERTEX_BIT | VK_SHADER_STAGE_FRAGMENT_BIT, 0, sizeof(VeinVkPush), push);
        } else {
            VkPipeline ypipe = e->pipe[c->active_fmt_idx];
            if (!ypipe) return -1;
            ai.pSetLayouts = &e->dsl;
            if (vkAllocateDescriptorSets(c->dev, &ai, &ds) != VK_SUCCESS) return -1;
            c->frame_desc_dirty[c->active_frame_slot] = 1;
            VkDescriptorImageInfo ii = { VK_NULL_HANDLE, tex->view, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL };
            VkWriteDescriptorSet wr;
            memset(&wr, 0, sizeof(wr));
            wr.sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET;
            wr.dstSet = ds;
            wr.dstBinding = 0;
            wr.descriptorCount = 1;
            wr.descriptorType = VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER;
            wr.pImageInfo = &ii;
            vkUpdateDescriptorSets(c->dev, 1, &wr, 0, NULL);

            vkCmdBindPipeline(c->cmd_buf, VK_PIPELINE_BIND_POINT_GRAPHICS, ypipe);
            vkCmdBindDescriptorSets(c->cmd_buf, VK_PIPELINE_BIND_POINT_GRAPHICS, e->pl, 0, 1, &ds, 0, NULL);
            vkCmdPushConstants(c->cmd_buf, e->pl, VK_SHADER_STAGE_VERTEX_BIT | VK_SHADER_STAGE_FRAGMENT_BIT, 0, sizeof(VeinVkPush), push);
        }
    } else if (c->has_lut && pipe_tex_lut) {
        ai.pSetLayouts = &c->dsl_tex_lut;
        if (vkAllocateDescriptorSets(c->dev, &ai, &ds) != VK_SUCCESS) return -1;
        c->frame_desc_dirty[c->active_frame_slot] = 1;
        VkDescriptorImageInfo ii0 = { c->linear_sampler, tex->view, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL };
        VkDescriptorImageInfo ii1 = { c->linear_sampler, c->lut_view, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL };
        VkWriteDescriptorSet wr[2];
        memset(wr, 0, sizeof(wr));
        wr[0].sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET;
        wr[0].dstSet = ds;
        wr[0].dstBinding = 0;
        wr[0].descriptorCount = 1;
        wr[0].descriptorType = VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER;
        wr[0].pImageInfo = &ii0;
        wr[1].sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET;
        wr[1].dstSet = ds;
        wr[1].dstBinding = 1;
        wr[1].descriptorCount = 1;
        wr[1].descriptorType = VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER;
        wr[1].pImageInfo = &ii1;
        vkUpdateDescriptorSets(c->dev, 2, wr, 0, NULL);

        vkCmdBindPipeline(c->cmd_buf, VK_PIPELINE_BIND_POINT_GRAPHICS, pipe_tex_lut);
        vkCmdBindDescriptorSets(c->cmd_buf, VK_PIPELINE_BIND_POINT_GRAPHICS, c->pl_tex_lut, 0, 1, &ds, 0, NULL);
        vkCmdPushConstants(c->cmd_buf, c->pl_tex_lut, VK_SHADER_STAGE_VERTEX_BIT | VK_SHADER_STAGE_FRAGMENT_BIT, 0, sizeof(VeinVkPush), push);
    } else {
        if (!pipe_tex) return -1;
        if (tex->cached_ds != VK_NULL_HANDLE) {
            ds = tex->cached_ds;
        } else {
            ai.pSetLayouts = &c->dsl_tex;
            if (vkAllocateDescriptorSets(c->dev, &ai, &ds) != VK_SUCCESS) return -1;
            c->frame_desc_dirty[c->active_frame_slot] = 1;
            VkDescriptorImageInfo ii = { c->linear_sampler, tex->view, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL };
            VkWriteDescriptorSet wr;
            memset(&wr, 0, sizeof(wr));
            wr.sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET;
            wr.dstSet = ds;
            wr.dstBinding = 0;
            wr.descriptorCount = 1;
            wr.descriptorType = VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER;
            wr.pImageInfo = &ii;
            vkUpdateDescriptorSets(c->dev, 1, &wr, 0, NULL);
        }

        vkCmdBindPipeline(c->cmd_buf, VK_PIPELINE_BIND_POINT_GRAPHICS, pipe_tex);
        vkCmdBindDescriptorSets(c->cmd_buf, VK_PIPELINE_BIND_POINT_GRAPHICS, c->pl_tex, 0, 1, &ds, 0, NULL);
        vkCmdPushConstants(c->cmd_buf, c->pl_tex, VK_SHADER_STAGE_VERTEX_BIT | VK_SHADER_STAGE_FRAGMENT_BIT, 0, sizeof(VeinVkPush), push);
    }
    vkCmdDraw(c->cmd_buf, 4, 1, 0, 0);
    return 0;
}

int32_t vein_vk_capture_and_blur(uint64_t ctx_id, uint64_t target_id, float x, float y, float w, float h, float alpha, int32_t fb_w, int32_t fb_h) {
    VkCtx *c = get_vk(ctx_id);
    VkTargetSlot *t = get_target(c, target_id);
    if (!c || !t || !c->in_frame || fb_w <= 0 || fb_h <= 0) return -1;

    // Validate the blur pipelines and allocate the descriptor set before ending
    // the active render pass, so failure paths leave the frame cleanly intact.
    VkPipeline pipe_blur = c->pipe_blur[t->fmt_idx];
    VkPipeline pipe_blur_lut = c->pipe_blur_lut[t->fmt_idx];
    if (!pipe_blur) return -1;

    VkDescriptorSet ds = VK_NULL_HANDLE;
    VkDescriptorSetAllocateInfo ai;
    memset(&ai, 0, sizeof(ai));
    ai.sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO;
    ai.descriptorPool = c->desc_pool;
    ai.descriptorSetCount = 1;
    ai.pSetLayouts = (c->has_lut && pipe_blur_lut) ? &c->dsl_tex_lut : &c->dsl_tex;
    if (vkAllocateDescriptorSets(c->dev, &ai, &ds) != VK_SUCCESS) return -1;
    c->frame_desc_dirty[c->active_frame_slot] = 1;

    vkCmdEndRenderPass(c->cmd_buf);

    VkImageMemoryBarrier bars[2];
    memset(bars, 0, sizeof(bars));
    bars[0].sType = VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER;
    bars[0].srcQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED;
    bars[0].dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED;
    bars[0].oldLayout = VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL;
    bars[0].newLayout = VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL;
    bars[0].srcAccessMask = VK_ACCESS_COLOR_ATTACHMENT_WRITE_BIT;
    bars[0].dstAccessMask = VK_ACCESS_TRANSFER_READ_BIT;
    bars[0].image = t->image;
    bars[0].subresourceRange.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
    bars[0].subresourceRange.levelCount = 1;
    bars[0].subresourceRange.layerCount = 1;

    bars[1].sType = VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER;
    bars[1].srcQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED;
    bars[1].dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED;
    bars[1].oldLayout = VK_IMAGE_LAYOUT_UNDEFINED;
    bars[1].newLayout = VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL;
    bars[1].dstAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT;
    bars[1].image = t->capture_image;
    bars[1].subresourceRange.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
    bars[1].subresourceRange.levelCount = 1;
    bars[1].subresourceRange.layerCount = 1;
    vkCmdPipelineBarrier(c->cmd_buf, VK_PIPELINE_STAGE_COLOR_ATTACHMENT_OUTPUT_BIT, VK_PIPELINE_STAGE_TRANSFER_BIT, 0, 0, NULL, 0, NULL, 2, bars);

    VkImageBlit blit;
    memset(&blit, 0, sizeof(blit));
    blit.srcSubresource.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
    blit.srcSubresource.layerCount = 1;
    blit.srcOffsets[1].x = t->width;
    blit.srcOffsets[1].y = t->height;
    blit.srcOffsets[1].z = 1;
    blit.dstSubresource.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
    blit.dstSubresource.layerCount = 1;
    blit.dstOffsets[1].x = t->cap_w;
    blit.dstOffsets[1].y = t->cap_h;
    blit.dstOffsets[1].z = 1;
    vkCmdBlitImage(c->cmd_buf, t->image, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL, t->capture_image, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, 1, &blit, VK_FILTER_LINEAR);

    bars[0].oldLayout = VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL;
    bars[0].newLayout = VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL;
    bars[0].srcAccessMask = VK_ACCESS_TRANSFER_READ_BIT;
    bars[0].dstAccessMask = VK_ACCESS_COLOR_ATTACHMENT_WRITE_BIT;
    bars[1].oldLayout = VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL;
    bars[1].newLayout = VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL;
    bars[1].srcAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT;
    bars[1].dstAccessMask = VK_ACCESS_SHADER_READ_BIT;
    vkCmdPipelineBarrier(c->cmd_buf, VK_PIPELINE_STAGE_TRANSFER_BIT, VK_PIPELINE_STAGE_COLOR_ATTACHMENT_OUTPUT_BIT | VK_PIPELINE_STAGE_FRAGMENT_SHADER_BIT, 0, 0, NULL, 0, NULL, 2, bars);

    VkRenderPassBeginInfo rpbi;
    memset(&rpbi, 0, sizeof(rpbi));
    rpbi.sType = VK_STRUCTURE_TYPE_RENDER_PASS_BEGIN_INFO;
    rpbi.renderPass = c->rp_load[t->fmt_idx];
    rpbi.framebuffer = t->fb;
    rpbi.renderArea.extent.width = (uint32_t)t->width;
    rpbi.renderArea.extent.height = (uint32_t)t->height;
    vkCmdBeginRenderPass(c->cmd_buf, &rpbi, VK_SUBPASS_CONTENTS_INLINE);
    set_vp_sc(c, t->width, t->height);

    VeinVkPush push;
    memset(&push, 0, sizeof(push));
    float nx0 = (x / (float)fb_w) * 2.0f - 1.0f;
    float ny0 = (y / (float)fb_h) * 2.0f - 1.0f;
    float nxw = (w / (float)fb_w) * 2.0f;
    float nyh = (h / (float)fb_h) * 2.0f;
    push.pos_a[0] = nxw; push.pos_a[1] = 0.0f; push.pos_a[2] = 0.0f; push.pos_a[3] = nyh;
    push.pos_b[0] = nx0; push.pos_b[1] = ny0;  push.pos_b[2] = x / (float)fb_w; push.pos_b[3] = y / (float)fb_h;
    push.tex_a[0] = w / (float)fb_w; push.tex_a[1] = 0.0f; push.tex_a[2] = 0.0f; push.tex_a[3] = h / (float)fb_h;
    push.misc[0] = alpha;

    if (c->has_lut && pipe_blur_lut) {
        VkDescriptorImageInfo ii0 = { c->linear_sampler, t->capture_view, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL };
        VkDescriptorImageInfo ii1 = { c->linear_sampler, c->lut_view, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL };
        VkWriteDescriptorSet wr[2];
        memset(wr, 0, sizeof(wr));
        wr[0].sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET;
        wr[0].dstSet = ds; wr[0].dstBinding = 0; wr[0].descriptorCount = 1;
        wr[0].descriptorType = VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER; wr[0].pImageInfo = &ii0;
        wr[1].sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET;
        wr[1].dstSet = ds; wr[1].dstBinding = 1; wr[1].descriptorCount = 1;
        wr[1].descriptorType = VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER; wr[1].pImageInfo = &ii1;
        vkUpdateDescriptorSets(c->dev, 2, wr, 0, NULL);
        vkCmdBindPipeline(c->cmd_buf, VK_PIPELINE_BIND_POINT_GRAPHICS, pipe_blur_lut);
        vkCmdBindDescriptorSets(c->cmd_buf, VK_PIPELINE_BIND_POINT_GRAPHICS, c->pl_tex_lut, 0, 1, &ds, 0, NULL);
        vkCmdPushConstants(c->cmd_buf, c->pl_tex_lut, VK_SHADER_STAGE_VERTEX_BIT | VK_SHADER_STAGE_FRAGMENT_BIT, 0, sizeof(VeinVkPush), &push);
    } else {
        VkDescriptorImageInfo ii = { c->linear_sampler, t->capture_view, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL };
        VkWriteDescriptorSet wr;
        memset(&wr, 0, sizeof(wr));
        wr.sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET;
        wr.dstSet = ds; wr.dstBinding = 0; wr.descriptorCount = 1;
        wr.descriptorType = VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER; wr.pImageInfo = &ii;
        vkUpdateDescriptorSets(c->dev, 1, &wr, 0, NULL);
        vkCmdBindPipeline(c->cmd_buf, VK_PIPELINE_BIND_POINT_GRAPHICS, pipe_blur);
        vkCmdBindDescriptorSets(c->cmd_buf, VK_PIPELINE_BIND_POINT_GRAPHICS, c->pl_tex, 0, 1, &ds, 0, NULL);
        vkCmdPushConstants(c->cmd_buf, c->pl_tex, VK_SHADER_STAGE_VERTEX_BIT | VK_SHADER_STAGE_FRAGMENT_BIT, 0, sizeof(VeinVkPush), &push);
    }
    vkCmdDraw(c->cmd_buf, 4, 1, 0, 0);
    return 0;
}

static int32_t vein_vk_end_frame_impl(uint64_t ctx_id, uint64_t target_id, int32_t wait_sync_fd, int32_t *out_signal_sync_fd, int async_nosync) {
    VkCtx *c = get_vk(ctx_id);
    if (!c || !c->in_frame) return -1;
    VkTargetSlot *t = get_target(c, target_id);
    uint32_t s = c->active_frame_slot;
    VkCommandBuffer cmd = c->frame_cmds[s];
    VkCommandBuffer acq_cmd = c->frame_acq_cmds[s];
    VkFence fence = c->frame_fences[s];
    uint32_t ndm = c->frame_dmabuf_count[s];
    c->frame_dmabuf_count[s] = 0u;

    vkCmdEndRenderPass(cmd);

    // Release external DMA-BUF images back to VK_QUEUE_FAMILY_EXTERNAL / GENERAL after sampling.
    if (ndm > 0u) {
        VkImageMemoryBarrier rel_bars[VK_MAX_FRAME_DMABUFS];
        uint32_t rel_n = 0u;
        for (uint32_t di = 0u; di < ndm && rel_n < VK_MAX_FRAME_DMABUFS; di++) {
            uint32_t tidx = c->frame_dmabuf_idxs[s][di];
            if (tidx >= MAX_VK_TEXS) continue;
            VkTexSlot *dt = &c->texs[tidx];
            if (!dt->in_use || dt->image == VK_NULL_HANDLE) continue;
            VkImageMemoryBarrier *b = &rel_bars[rel_n++];
            memset(b, 0, sizeof(*b));
            b->sType = VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER;
            b->oldLayout = VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL;
            b->newLayout = VK_IMAGE_LAYOUT_GENERAL;
            b->srcAccessMask = VK_ACCESS_SHADER_READ_BIT;
            b->dstAccessMask = 0;
            b->srcQueueFamilyIndex = c->queue_family;
            b->dstQueueFamilyIndex = VK_QUEUE_FAMILY_EXTERNAL;
            b->image = dt->image;
            b->subresourceRange.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
            b->subresourceRange.levelCount = 1u;
            b->subresourceRange.layerCount = 1u;
        }
        if (rel_n > 0u) {
            vkCmdPipelineBarrier(
                cmd,
                VK_PIPELINE_STAGE_FRAGMENT_SHADER_BIT,
                VK_PIPELINE_STAGE_BOTTOM_OF_PIPE_BIT,
                0, 0, NULL, 0, NULL, rel_n, rel_bars
            );
        }
    }

    if (t && t->is_scanout) {
        VkImageMemoryBarrier bar;
        memset(&bar, 0, sizeof(bar));
        bar.sType = VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER;
        bar.oldLayout = VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL;
        bar.newLayout = VK_IMAGE_LAYOUT_GENERAL;
        bar.srcAccessMask = VK_ACCESS_COLOR_ATTACHMENT_WRITE_BIT;
        bar.dstAccessMask = VK_ACCESS_MEMORY_READ_BIT;
        bar.srcQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED;
        bar.dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED;
        bar.image = t->image;
        bar.subresourceRange.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
        bar.subresourceRange.levelCount = 1u;
        bar.subresourceRange.layerCount = 1u;
        vkCmdPipelineBarrier(
            cmd,
            VK_PIPELINE_STAGE_COLOR_ATTACHMENT_OUTPUT_BIT,
            VK_PIPELINE_STAGE_ALL_COMMANDS_BIT,
            0, 0, NULL, 0, NULL, 1, &bar
        );
        t->current_layout = VK_IMAGE_LAYOUT_GENERAL;
    } else if (t) {
        t->current_layout = VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL;
    }
    c->in_frame = 0;
    if (vkEndCommandBuffer(cmd) != VK_SUCCESS) return -1;

    // Record pre-render-pass external DMA-BUF acquire barriers in acq_cmd so every
    // sampled client DMA-BUF transitions GENERAL -> SHADER_READ_ONLY_OPTIMAL and
    // invalidates GPU L2/DCC caches before cmd begins its render pass.
    VkCommandBuffer submit_cmds[2];
    uint32_t submit_cmd_count = 0u;
    if (ndm > 0u && acq_cmd != VK_NULL_HANDLE) {
        VkImageMemoryBarrier acq_bars[VK_MAX_FRAME_DMABUFS];
        uint32_t acq_n = 0u;
        for (uint32_t di = 0u; di < ndm && acq_n < VK_MAX_FRAME_DMABUFS; di++) {
            uint32_t tidx = c->frame_dmabuf_idxs[s][di];
            if (tidx >= MAX_VK_TEXS) continue;
            VkTexSlot *dt = &c->texs[tidx];
            if (!dt->in_use || dt->image == VK_NULL_HANDLE) continue;
            VkImageMemoryBarrier *b = &acq_bars[acq_n++];
            memset(b, 0, sizeof(*b));
            b->sType = VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER;
            b->oldLayout = VK_IMAGE_LAYOUT_GENERAL;
            b->newLayout = VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL;
            b->srcAccessMask = VK_ACCESS_MEMORY_WRITE_BIT;
            b->dstAccessMask = VK_ACCESS_SHADER_READ_BIT;
            b->srcQueueFamilyIndex = VK_QUEUE_FAMILY_EXTERNAL;
            b->dstQueueFamilyIndex = c->queue_family;
            b->image = dt->image;
            b->subresourceRange.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
            b->subresourceRange.levelCount = 1u;
            b->subresourceRange.layerCount = 1u;
        }
        if (acq_n > 0u) {
            vkResetCommandBuffer(acq_cmd, 0);
            VkCommandBufferBeginInfo abi;
            memset(&abi, 0, sizeof(abi));
            abi.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO;
            abi.flags = VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT;
            if (vkBeginCommandBuffer(acq_cmd, &abi) != VK_SUCCESS) return -1;
            vkCmdPipelineBarrier(
                acq_cmd,
                VK_PIPELINE_STAGE_TOP_OF_PIPE_BIT,
                VK_PIPELINE_STAGE_FRAGMENT_SHADER_BIT,
                0, 0, NULL, 0, NULL, acq_n, acq_bars
            );
            if (vkEndCommandBuffer(acq_cmd) != VK_SUCCESS) return -1;
            submit_cmds[submit_cmd_count++] = acq_cmd;
        }
    }
    submit_cmds[submit_cmd_count++] = cmd;

    VkSemaphore wait_sem = VK_NULL_HANDLE;
    VkSemaphore sig_sem = VK_NULL_HANDLE;
    if (out_signal_sync_fd) *out_signal_sync_fd = -1;
    if (wait_sync_fd >= 0) {
        if (!c->has_ext_sem || !c->p_vkImportSemaphoreFdKHR) {
            return -1;
        }
        VkSemaphoreCreateInfo sci = { VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO, NULL, 0 };
        if (vkCreateSemaphore(c->dev, &sci, NULL, &wait_sem) != VK_SUCCESS) {
            return -1;
        }
        VkImportSemaphoreFdInfoKHR imp;
        memset(&imp, 0, sizeof(imp));
        imp.sType = VK_STRUCTURE_TYPE_IMPORT_SEMAPHORE_FD_INFO_KHR;
        imp.semaphore = wait_sem;
        imp.flags = VK_SEMAPHORE_IMPORT_TEMPORARY_BIT;
        imp.handleType = VK_EXTERNAL_SEMAPHORE_HANDLE_TYPE_SYNC_FD_BIT;
        imp.fd = fcntl(wait_sync_fd, F_DUPFD_CLOEXEC, 3);
        if (imp.fd < 0 || c->p_vkImportSemaphoreFdKHR(c->dev, &imp) != VK_SUCCESS) {
            if (imp.fd >= 0) close(imp.fd);
            vkDestroySemaphore(c->dev, wait_sem, NULL);
            return -1;
        }
    }
    if (out_signal_sync_fd && c->has_ext_sem && c->p_vkGetSemaphoreFdKHR) {
        VkExportSemaphoreCreateInfo esci;
        memset(&esci, 0, sizeof(esci));
        esci.sType = VK_STRUCTURE_TYPE_EXPORT_SEMAPHORE_CREATE_INFO;
        esci.handleTypes = VK_EXTERNAL_SEMAPHORE_HANDLE_TYPE_SYNC_FD_BIT;
        VkSemaphoreCreateInfo sci = { VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO, &esci, 0 };
        if (vkCreateSemaphore(c->dev, &sci, NULL, &sig_sem) != VK_SUCCESS) {
            sig_sem = VK_NULL_HANDLE;
        }
    }

    // Export unsignaled implicit dma_resv write fences from sampled client DMA-BUFs so
    // Vulkan waits on client GPU producers (OpenGL/EGL/Vulkan) before fragment sampling.
    VkSemaphore all_waits[1u + VK_MAX_FRAME_DMABUFS];
    VkPipelineStageFlags all_stages[1u + VK_MAX_FRAME_DMABUFS];
    uint32_t n_waits = 0u;
    uint32_t dm_wait_n = 0u;
    if (wait_sem) {
        all_waits[n_waits] = wait_sem;
        all_stages[n_waits] = VK_PIPELINE_STAGE_COLOR_ATTACHMENT_OUTPUT_BIT | VK_PIPELINE_STAGE_FRAGMENT_SHADER_BIT;
        n_waits++;
    }
#ifdef DMA_BUF_IOCTL_EXPORT_SYNC_FILE
    if (ndm > 0u && c->has_ext_sem && c->p_vkImportSemaphoreFdKHR != NULL) {
        for (uint32_t di = 0u; di < ndm && dm_wait_n < VK_MAX_FRAME_DMABUFS; di++) {
            uint32_t tidx = c->frame_dmabuf_idxs[s][di];
            if (tidx >= MAX_VK_TEXS) continue;
            VkTexSlot *dt = &c->texs[tidx];
            if (!dt->in_use || !dt->has_dmabuf_fd || dt->dmabuf_fd < 0) continue;
            struct dma_buf_export_sync_file exp_sync;
            memset(&exp_sync, 0, sizeof(exp_sync));
            exp_sync.flags = DMA_BUF_SYNC_READ;
            exp_sync.fd = -1;
            if (ioctl(dt->dmabuf_fd, DMA_BUF_IOCTL_EXPORT_SYNC_FILE, &exp_sync) != 0 || exp_sync.fd < 0) {
                continue;
            }
            struct pollfd pfd;
            pfd.fd = exp_sync.fd;
            pfd.events = POLLIN;
            pfd.revents = 0;
            if (poll(&pfd, 1, 0) > 0) {
                close(exp_sync.fd);
                continue;
            }
            if (c->frame_wait_sems[s][dm_wait_n] == VK_NULL_HANDLE) {
                VkSemaphoreCreateInfo wsci = { VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO, NULL, 0 };
                if (vkCreateSemaphore(c->dev, &wsci, NULL, &c->frame_wait_sems[s][dm_wait_n]) != VK_SUCCESS) {
                    c->frame_wait_sems[s][dm_wait_n] = VK_NULL_HANDLE;
                }
            }
            VkSemaphore wsem = c->frame_wait_sems[s][dm_wait_n];
            if (wsem == VK_NULL_HANDLE) {
                close(exp_sync.fd);
                continue;
            }
            VkImportSemaphoreFdInfoKHR imp;
            memset(&imp, 0, sizeof(imp));
            imp.sType = VK_STRUCTURE_TYPE_IMPORT_SEMAPHORE_FD_INFO_KHR;
            imp.semaphore = wsem;
            imp.flags = VK_SEMAPHORE_IMPORT_TEMPORARY_BIT;
            imp.handleType = VK_EXTERNAL_SEMAPHORE_HANDLE_TYPE_SYNC_FD_BIT;
            imp.fd = exp_sync.fd;
            if (c->p_vkImportSemaphoreFdKHR(c->dev, &imp) == VK_SUCCESS) {
                all_waits[n_waits] = wsem;
                all_stages[n_waits] = VK_PIPELINE_STAGE_FRAGMENT_SHADER_BIT;
                n_waits++;
                dm_wait_n++;
            } else {
                close(exp_sync.fd);
            }
        }
    }
#endif

    int has_scanout_fd = (t && t->is_scanout && t->has_dmabuf_fd && t->dmabuf_fd >= 0);
    int want_export_sync = (async_nosync && wait_sem == VK_NULL_HANDLE && sig_sem == VK_NULL_HANDLE &&
                            c->frame_sync_sems[s] != VK_NULL_HANDLE && c->p_vkGetSemaphoreFdKHR != NULL &&
                            (has_scanout_fd || ndm > 0u));
    VkSemaphore scanout_sem = want_export_sync ? c->frame_sync_sems[s] : VK_NULL_HANDLE;

    vkResetFences(c->dev, 1, &fence);
    VkSubmitInfo si;
    memset(&si, 0, sizeof(si));
    si.sType = VK_STRUCTURE_TYPE_SUBMIT_INFO;
    si.commandBufferCount = submit_cmd_count;
    si.pCommandBuffers = submit_cmds;
    if (n_waits > 0u) {
        si.waitSemaphoreCount = n_waits;
        si.pWaitSemaphores = all_waits;
        si.pWaitDstStageMask = all_stages;
    }
    if (sig_sem) {
        si.signalSemaphoreCount = 1;
        si.pSignalSemaphores = &sig_sem;
    } else if (scanout_sem) {
        si.signalSemaphoreCount = 1;
        si.pSignalSemaphores = &scanout_sem;
    }

    int rc = (vkQueueSubmit(c->queue, 1, &si, fence) == VK_SUCCESS) ? 0 : -1;
    if (rc != 0 && dm_wait_n > 0u) {
        for (uint32_t wi = 0u; wi < dm_wait_n; wi++) {
            if (c->frame_wait_sems[s][wi]) {
                vkDestroySemaphore(c->dev, c->frame_wait_sems[s][wi], NULL);
                c->frame_wait_sems[s][wi] = VK_NULL_HANDLE;
            }
        }
    }
    if (async_nosync && wait_sem == VK_NULL_HANDLE && sig_sem == VK_NULL_HANDLE) {
        if (rc == 0) {
            if (t) {
                t->last_frame_slot = s;
                t->has_last_frame = 1u;
            }
            int synced_scanout = 0;
            if (scanout_sem) {
                VkSemaphoreGetFdInfoKHR gfi;
                memset(&gfi, 0, sizeof(gfi));
                gfi.sType = VK_STRUCTURE_TYPE_SEMAPHORE_GET_FD_INFO_KHR;
                gfi.semaphore = scanout_sem;
                gfi.handleType = VK_EXTERNAL_SEMAPHORE_HANDLE_TYPE_SYNC_FD_BIT;
                int sync_fd = -1;
                if (c->p_vkGetSemaphoreFdKHR(c->dev, &gfi, &sync_fd) == VK_SUCCESS && sync_fd >= 0) {
#ifdef DMA_BUF_IOCTL_IMPORT_SYNC_FILE
                    if (has_scanout_fd) {
                        struct dma_buf_import_sync_file imp_sync;
                        memset(&imp_sync, 0, sizeof(imp_sync));
                        imp_sync.flags = DMA_BUF_SYNC_WRITE;
                        imp_sync.fd = sync_fd;
                        if (ioctl(t->dmabuf_fd, DMA_BUF_IOCTL_IMPORT_SYNC_FILE, &imp_sync) == 0) {
                            synced_scanout = 1;
                        }
                    }
                    // Also attach a READ fence onto every sampled client DMA-BUF so clients
                    // cannot clear/overwrite buffers while our GPU is still sampling them.
                    for (uint32_t di = 0u; di < ndm; di++) {
                        uint32_t tidx = c->frame_dmabuf_idxs[s][di];
                        if (tidx >= MAX_VK_TEXS) continue;
                        VkTexSlot *dt = &c->texs[tidx];
                        if (!dt->in_use || !dt->has_dmabuf_fd || dt->dmabuf_fd < 0) continue;
                        struct dma_buf_import_sync_file imp_read;
                        memset(&imp_read, 0, sizeof(imp_read));
                        imp_read.flags = DMA_BUF_SYNC_READ;
                        imp_read.fd = sync_fd;
                        (void)ioctl(dt->dmabuf_fd, DMA_BUF_IOCTL_IMPORT_SYNC_FILE, &imp_read);
                    }
#endif
                    close(sync_fd);
                } else {
                    if (sync_fd >= 0) close(sync_fd);
                    vkWaitForFences(c->dev, 1, &fence, VK_TRUE, UINT64_MAX);
                    vkDestroySemaphore(c->dev, scanout_sem, NULL);
                    c->frame_sync_sems[s] = vk_create_sync_fd_semaphore(c);
                    return 0;
                }
            }
            if (t && t->is_scanout && !synced_scanout) {
                vkWaitForFences(c->dev, 1, &fence, VK_TRUE, UINT64_MAX);
            } else {
                c->frame_pending[s] = 1;
            }
        }
        return rc;
    }
    if (rc == 0 && sig_sem && out_signal_sync_fd) {
        VkSemaphoreGetFdInfoKHR gfi;
        memset(&gfi, 0, sizeof(gfi));
        gfi.sType = VK_STRUCTURE_TYPE_SEMAPHORE_GET_FD_INFO_KHR;
        gfi.semaphore = sig_sem;
        gfi.handleType = VK_EXTERNAL_SEMAPHORE_HANDLE_TYPE_SYNC_FD_BIT;
        int fd = -1;
        if (c->p_vkGetSemaphoreFdKHR(c->dev, &gfi, &fd) == VK_SUCCESS && fd >= 0) {
            *out_signal_sync_fd = fd;
        } else {
            if (fd >= 0) close(fd);
            rc = -1;
        }
    }
    if (rc == 0) {
        vkWaitForFences(c->dev, 1, &fence, VK_TRUE, UINT64_MAX);
        vk_flush_deferred_destroy(c);
    }
    if (wait_sem) vkDestroySemaphore(c->dev, wait_sem, NULL);
    if (sig_sem) vkDestroySemaphore(c->dev, sig_sem, NULL);
    return rc;
}

int32_t vein_vk_end_frame(uint64_t ctx_id, uint64_t target_id, int32_t wait_sync_fd, int32_t *out_signal_sync_fd) {
    return vein_vk_end_frame_impl(ctx_id, target_id, wait_sync_fd, out_signal_sync_fd, 0);
}

int32_t vein_vk_end_frame_nosync(uint64_t ctx_id, uint64_t target_id, int32_t wait_sync_fd) {
    return vein_vk_end_frame_impl(ctx_id, target_id, wait_sync_fd, NULL, 1);
}

static int ensure_readback_buf(VkCtx *c, VkDeviceSize needed) {
    if (needed == 0) return -1;
    if (c->rb_buf && c->rb_mem && c->rb_mapped && c->rb_cap >= needed) {
        return 0;
    }
    // Old staging memory may still be referenced by pending frame work.
    vk_wait_all_frames(c);
    if (c->dev) vkDeviceWaitIdle(c->dev);
    if (c->rb_mapped && c->rb_mem) {
        vkUnmapMemory(c->dev, c->rb_mem);
        c->rb_mapped = NULL;
    }
    if (c->rb_mem) { vkFreeMemory(c->dev, c->rb_mem, NULL); c->rb_mem = VK_NULL_HANDLE; }
    if (c->rb_buf) { vkDestroyBuffer(c->dev, c->rb_buf, NULL); c->rb_buf = VK_NULL_HANDLE; }
    c->rb_cap = 0;
    c->rb_coherent = 0;

    VkBufferCreateInfo bci;
    memset(&bci, 0, sizeof(bci));
    bci.sType = VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO;
    bci.size = needed;
    bci.usage = VK_BUFFER_USAGE_TRANSFER_DST_BIT;
    bci.sharingMode = VK_SHARING_MODE_EXCLUSIVE;
    if (vkCreateBuffer(c->dev, &bci, NULL, &c->rb_buf) != VK_SUCCESS) {
        c->rb_buf = VK_NULL_HANDLE;
        return -1;
    }

    VkMemoryRequirements mr;
    vkGetBufferMemoryRequirements(c->dev, c->rb_buf, &mr);
    // Strongly prefer HOST_CACHED system RAM so CPU readback runs at ~30 GB/s instead of ~30 MB/s uncached WC BAR reads!
    int coherent = 1;
    uint32_t mt = find_mem_type(
        c, mr.memoryTypeBits,
        VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT | VK_MEMORY_PROPERTY_HOST_CACHED_BIT
    );
    if (mt == UINT32_MAX) {
        mt = find_mem_type(c, mr.memoryTypeBits, VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_CACHED_BIT);
        coherent = 0;
    }
    if (mt == UINT32_MAX) {
        mt = find_mem_type(c, mr.memoryTypeBits, VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT);
        coherent = 1;
    }
    if (mt == UINT32_MAX) {
        vkDestroyBuffer(c->dev, c->rb_buf, NULL);
        c->rb_buf = VK_NULL_HANDLE;
        return -1;
    }

    VkMemoryAllocateInfo mai;
    memset(&mai, 0, sizeof(mai));
    mai.sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO;
    mai.allocationSize = mr.size;
    mai.memoryTypeIndex = mt;
    if (vkAllocateMemory(c->dev, &mai, NULL, &c->rb_mem) != VK_SUCCESS) {
        vkDestroyBuffer(c->dev, c->rb_buf, NULL);
        c->rb_buf = VK_NULL_HANDLE;
        c->rb_mem = VK_NULL_HANDLE;
        return -1;
    }
    if (vkBindBufferMemory(c->dev, c->rb_buf, c->rb_mem, 0) != VK_SUCCESS) {
        vkFreeMemory(c->dev, c->rb_mem, NULL);
        vkDestroyBuffer(c->dev, c->rb_buf, NULL);
        c->rb_buf = VK_NULL_HANDLE;
        c->rb_mem = VK_NULL_HANDLE;
        return -1;
    }
    if (vkMapMemory(c->dev, c->rb_mem, 0, VK_WHOLE_SIZE, 0, &c->rb_mapped) != VK_SUCCESS) {
        vkFreeMemory(c->dev, c->rb_mem, NULL);
        vkDestroyBuffer(c->dev, c->rb_buf, NULL);
        c->rb_buf = VK_NULL_HANDLE;
        c->rb_mem = VK_NULL_HANDLE;
        c->rb_mapped = NULL;
        return -1;
    }
    c->rb_cap = needed;
    c->rb_coherent = coherent;
    return 0;
}

static int32_t vein_vk_read_pixels_impl(
    uint64_t ctx_id,
    uint64_t target_id,
    int32_t x,
    int32_t y,
    int32_t w,
    int32_t h,
    uint8_t *out_buf,
    size_t out_cap,
    int want_bgra
) {
    VkCtx *c = get_vk(ctx_id);
    VkTargetSlot *t = get_target(c, target_id);
    if (!c || !t || !out_buf || w <= 0 || h <= 0) return -1;
    if (x < 0 || y < 0) return -1;
    int64_t x64 = (int64_t)x;
    int64_t y64 = (int64_t)y;
    int64_t w64 = (int64_t)w;
    int64_t h64 = (int64_t)h;
    if (x64 + w64 > (int64_t)t->width || y64 + h64 > (int64_t)t->height) return -1;
    uint64_t pixel_count = (uint64_t)w * (uint64_t)h;
    if (pixel_count > (uint64_t)INT32_MAX / 4u) return -1;
    size_t needed = (size_t)(pixel_count * 4u);
    if (out_cap < needed) return -1;

    vk_wait_all_frames(c);
    if (ensure_readback_buf(c, (VkDeviceSize)needed) != 0) return -1;

    VkImageLayout orig_layout = t->current_layout;
    VkPipelineStageFlags orig_stage;
    VkAccessFlags orig_access;
    if (orig_layout == VK_IMAGE_LAYOUT_UNDEFINED) {
        orig_stage = VK_PIPELINE_STAGE_TOP_OF_PIPE_BIT;
        orig_access = 0;
    } else if (orig_layout == VK_IMAGE_LAYOUT_GENERAL) {
        orig_stage = VK_PIPELINE_STAGE_ALL_COMMANDS_BIT;
        orig_access = VK_ACCESS_MEMORY_READ_BIT;
    } else {
        orig_stage = VK_PIPELINE_STAGE_COLOR_ATTACHMENT_OUTPUT_BIT;
        orig_access = VK_ACCESS_COLOR_ATTACHMENT_WRITE_BIT;
    }

    if (run_oneshot_begin(c) != 0) return -1;
    VkImageMemoryBarrier bar;
    memset(&bar, 0, sizeof(bar));
    bar.sType = VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER;
    bar.srcQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED;
    bar.dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED;
    bar.oldLayout = orig_layout;
    bar.newLayout = VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL;
    bar.srcAccessMask = orig_access;
    bar.dstAccessMask = VK_ACCESS_TRANSFER_READ_BIT;
    bar.image = t->image;
    bar.subresourceRange.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
    bar.subresourceRange.levelCount = 1;
    bar.subresourceRange.layerCount = 1;
    vkCmdPipelineBarrier(c->cmd_buf, orig_stage, VK_PIPELINE_STAGE_TRANSFER_BIT, 0, 0, NULL, 0, NULL, 1, &bar);

    VkBufferImageCopy reg;
    memset(&reg, 0, sizeof(reg));
    reg.imageSubresource.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
    reg.imageSubresource.layerCount = 1;
    reg.imageOffset.x = x;
    reg.imageOffset.y = y;
    reg.imageExtent.width = (uint32_t)w;
    reg.imageExtent.height = (uint32_t)h;
    reg.imageExtent.depth = 1;
    vkCmdCopyImageToBuffer(c->cmd_buf, t->image, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL, c->rb_buf, 1, &reg);

    bar.oldLayout = VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL;
    bar.newLayout = orig_layout;
    bar.srcAccessMask = VK_ACCESS_TRANSFER_READ_BIT;
    bar.dstAccessMask = orig_access;
    VkBufferMemoryBarrier bbar;
    memset(&bbar, 0, sizeof(bbar));
    bbar.sType = VK_STRUCTURE_TYPE_BUFFER_MEMORY_BARRIER;
    bbar.srcAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT;
    bbar.dstAccessMask = VK_ACCESS_HOST_READ_BIT;
    bbar.srcQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED;
    bbar.dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED;
    bbar.buffer = c->rb_buf;
    bbar.offset = 0;
    bbar.size = (VkDeviceSize)needed;
    vkCmdPipelineBarrier(
        c->cmd_buf,
        VK_PIPELINE_STAGE_TRANSFER_BIT,
        orig_stage | VK_PIPELINE_STAGE_HOST_BIT,
        0,
        0, NULL,
        1, &bbar,
        1, &bar
    );
    if (run_oneshot_end(c) != 0) return -1;

    if (!c->rb_coherent) {
        VkMappedMemoryRange rng;
        memset(&rng, 0, sizeof(rng));
        rng.sType = VK_STRUCTURE_TYPE_MAPPED_MEMORY_RANGE;
        rng.memory = c->rb_mem;
        rng.offset = 0;
        rng.size = VK_WHOLE_SIZE;
        vkInvalidateMappedMemoryRanges(c->dev, 1, &rng);
    }

    if (t->fmt_idx == 2u || t->fmt_idx == 3u) {
        const uint32_t *src32 = (const uint32_t *)c->rb_mapped;
        size_t pixels = (size_t)w * (size_t)h;
        int is_abgr = (t->fmt_idx == 2u);
        for (size_t i = 0; i < pixels; i++) {
            uint32_t px = src32[i];
            uint8_t c0 = (uint8_t)((px & 0x3FFu) >> 2);
            uint8_t c1 = (uint8_t)(((px >> 10) & 0x3FFu) >> 2);
            uint8_t c2 = (uint8_t)(((px >> 20) & 0x3FFu) >> 2);
            uint8_t a  = (uint8_t)(((px >> 30) & 0x3u) * 85u);
            uint8_t r = is_abgr ? c0 : c2;
            uint8_t g = c1;
            uint8_t b = is_abgr ? c2 : c0;
            if (want_bgra) {
                out_buf[i * 4u + 0u] = b;
                out_buf[i * 4u + 1u] = g;
                out_buf[i * 4u + 2u] = r;
                out_buf[i * 4u + 3u] = a;
            } else {
                out_buf[i * 4u + 0u] = r;
                out_buf[i * 4u + 1u] = g;
                out_buf[i * 4u + 2u] = b;
                out_buf[i * 4u + 3u] = a;
            }
        }
    } else {
        int need_swizzle = (want_bgra != (t->fmt_idx == 1u ? 1 : 0));
        if (!need_swizzle) {
            memcpy(out_buf, c->rb_mapped, needed);
        } else {
            const uint8_t *src = (const uint8_t *)c->rb_mapped;
            size_t pixels = (size_t)w * (size_t)h;
            for (size_t i = 0; i < pixels; i++) {
                out_buf[i * 4u + 0u] = src[i * 4u + 2u];
                out_buf[i * 4u + 1u] = src[i * 4u + 1u];
                out_buf[i * 4u + 2u] = src[i * 4u + 0u];
                out_buf[i * 4u + 3u] = src[i * 4u + 3u];
            }
        }
    }
    return (int32_t)needed;
}

int32_t vein_vk_read_pixels(uint64_t ctx_id, uint64_t target_id, int32_t x, int32_t y, int32_t w, int32_t h, uint8_t *out_rgba, size_t out_cap) {
    return vein_vk_read_pixels_impl(ctx_id, target_id, x, y, w, h, out_rgba, out_cap, 0);
}

int32_t vein_vk_read_pixels_bgra(uint64_t ctx_id, uint64_t target_id, int32_t x, int32_t y, int32_t w, int32_t h, uint8_t *out_bgra, size_t out_cap) {
    return vein_vk_read_pixels_impl(ctx_id, target_id, x, y, w, h, out_bgra, out_cap, 1);
}
