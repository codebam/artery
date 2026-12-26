/*
 * SPDX-License-Identifier: MIT
 *
 * Standalone ASan/UBSan harness for the pure static helpers in
 * pkg/vein/c/vein_vulkan.c:
 *   fourcc_to_vk (line 227), fourcc_is_yuv (271), fourcc_swaps_chroma (279),
 *   resolve_ycbcr_model (283), resolve_ycbcr_range (295),
 *   resolve_ycbcr_siting_xy (301), vk_fmt_to_target_idx (508),
 *   vk_mk_h / get_vk / get_target / get_tex stale-handle rejection (176-208),
 *   and f32_to_f16 (327).
 *
 * The production translation unit is included directly so the static helpers
 * are exercised as compiled; only the few Vulkan/GBM entry points reachable
 * from the tested public guards have behaviour, and the rest are no-op stubs.
 *
 * Build:
 *   clang -std=c11 -Wall -Wextra -fsanitize=address,undefined \
 *     -fno-omit-frame-pointer -Ipkg/vein/c \
 *     $(pkg-config --cflags vulkan libdrm gbm) \
 *     tests/c_vein_vk_helpers_asan.c -o /tmp/t_vk_helpers
 */
#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wunused-function"
#include "vein_vulkan.c"
#pragma clang diagnostic pop

/* ---------------- minimal Vulkan / GBM stubs ---------------- */

static int g_vk_wait_idle_calls = 0;
static int g_vk_wait_fences_calls = 0;
static VkFence g_vk_last_waited_fence = VK_NULL_HANDLE;
static int g_vk_submit_calls = 0;
static uint32_t g_vk_last_submit_sig_count = 0;
static uint32_t g_vk_last_submit_cmd_count = 0;
static int g_vk_destroy_image_view_calls = 0;
static int g_vk_destroy_image_calls = 0;
static int g_vk_free_memory_calls = 0;
static int g_gbm_device_destroy_calls = 0;
static int g_gbm_bo_destroy_calls = 0;

VKAPI_ATTR VkResult VKAPI_CALL vkDeviceWaitIdle(VkDevice device)
{
	(void)device;
	g_vk_wait_idle_calls++;
	return VK_SUCCESS;
}

VKAPI_ATTR void VKAPI_CALL vkDestroyImageView(VkDevice device,
	VkImageView imageView, const VkAllocationCallbacks *pAllocator)
{
	(void)device;
	(void)imageView;
	(void)pAllocator;
	g_vk_destroy_image_view_calls++;
}

VKAPI_ATTR void VKAPI_CALL vkDestroyImage(VkDevice device, VkImage image,
	const VkAllocationCallbacks *pAllocator)
{
	(void)device;
	(void)image;
	(void)pAllocator;
	g_vk_destroy_image_calls++;
}

VKAPI_ATTR void VKAPI_CALL vkFreeMemory(VkDevice device, VkDeviceMemory memory,
	const VkAllocationCallbacks *pAllocator)
{
	(void)device;
	(void)memory;
	(void)pAllocator;
	g_vk_free_memory_calls++;
}

void gbm_device_destroy(struct gbm_device *gbm)
{
	(void)gbm;
	g_gbm_device_destroy_calls++;
}

void gbm_bo_destroy(struct gbm_bo *bo)
{
	(void)bo;
	g_gbm_bo_destroy_calls++;
}

struct gbm_device *gbm_create_device(int fd)
{
	(void)fd;
	return NULL;
}

struct gbm_bo *gbm_bo_create(struct gbm_device *gbm, uint32_t width,
	uint32_t height, uint32_t format, uint32_t flags)
{
	(void)gbm;
	(void)width;
	(void)height;
	(void)format;
	(void)flags;
	return NULL;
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
	return NULL;
}

int gbm_bo_get_fd(struct gbm_bo *bo)
{
	(void)bo;
	return -1;
}

uint32_t gbm_bo_get_stride(struct gbm_bo *bo)
{
	(void)bo;
	return 0u;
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
	return 0u;
}

/*
 * Remaining Vulkan entry points referenced by vein_vulkan.c. Only the paths
 * exercised above need real behaviour; these no-op stubs keep the harness
 * linkable with a plain clang invocation (no --gc-sections required).
 */

// needed: 79 parsed: 79 missing: []
// gbm: ['gbm_bo_create', 'gbm_bo_create_with_modifiers', 'gbm_bo_destroy', 'gbm_bo_get_fd', 'gbm_bo_get_modifier', 'gbm_bo_get_offset', 'gbm_bo_get_stride', 'gbm_create_device', 'gbm_device_destroy']
VKAPI_ATTR VkResult VKAPI_CALL vkAllocateCommandBuffers(VkDevice device,
	const VkCommandBufferAllocateInfo *pAllocateInfo,
	VkCommandBuffer *pCommandBuffers)
{
	(void)device;
	(void)pAllocateInfo;
	(void)pCommandBuffers;
	return VK_SUCCESS;
}
VKAPI_ATTR VkResult VKAPI_CALL vkAllocateDescriptorSets(VkDevice device,
	const VkDescriptorSetAllocateInfo *pAllocateInfo,
	VkDescriptorSet *pDescriptorSets)
{
	(void)device;
	(void)pAllocateInfo;
	(void)pDescriptorSets;
	return VK_SUCCESS;
}
VKAPI_ATTR VkResult VKAPI_CALL vkAllocateMemory(VkDevice device,
	const VkMemoryAllocateInfo *pAllocateInfo,
	const VkAllocationCallbacks *pAllocator, VkDeviceMemory *pMemory)
{
	(void)device;
	(void)pAllocateInfo;
	(void)pAllocator;
	(void)pMemory;
	return VK_SUCCESS;
}
VKAPI_ATTR VkResult VKAPI_CALL vkBeginCommandBuffer(
	VkCommandBuffer commandBuffer, const VkCommandBufferBeginInfo *pBeginInfo)
{
	(void)commandBuffer;
	(void)pBeginInfo;
	return VK_SUCCESS;
}
VKAPI_ATTR VkResult VKAPI_CALL vkBindBufferMemory(VkDevice device,
	VkBuffer buffer, VkDeviceMemory memory, VkDeviceSize memoryOffset)
{
	(void)device;
	(void)buffer;
	(void)memory;
	(void)memoryOffset;
	return VK_SUCCESS;
}
VKAPI_ATTR VkResult VKAPI_CALL vkBindImageMemory(VkDevice device, VkImage image,
	VkDeviceMemory memory, VkDeviceSize memoryOffset)
{
	(void)device;
	(void)image;
	(void)memory;
	(void)memoryOffset;
	return VK_SUCCESS;
}
VKAPI_ATTR VkResult VKAPI_CALL vkBindImageMemory2(VkDevice device,
	uint32_t bindInfoCount, const VkBindImageMemoryInfo *pBindInfos)
{
	(void)device;
	(void)bindInfoCount;
	(void)pBindInfos;
	return VK_SUCCESS;
}
VKAPI_ATTR void VKAPI_CALL vkCmdBeginRenderPass(VkCommandBuffer commandBuffer,
	const VkRenderPassBeginInfo *pRenderPassBegin, VkSubpassContents contents)
{
	(void)commandBuffer;
	(void)pRenderPassBegin;
	(void)contents;
}
VKAPI_ATTR void VKAPI_CALL vkCmdBindDescriptorSets(
	VkCommandBuffer commandBuffer, VkPipelineBindPoint pipelineBindPoint,
	VkPipelineLayout layout, uint32_t firstSet, uint32_t descriptorSetCount,
	const VkDescriptorSet *pDescriptorSets, uint32_t dynamicOffsetCount,
	const uint32_t *pDynamicOffsets)
{
	(void)commandBuffer;
	(void)pipelineBindPoint;
	(void)layout;
	(void)firstSet;
	(void)descriptorSetCount;
	(void)pDescriptorSets;
	(void)dynamicOffsetCount;
	(void)pDynamicOffsets;
}
VKAPI_ATTR void VKAPI_CALL vkCmdBindPipeline(VkCommandBuffer commandBuffer,
	VkPipelineBindPoint pipelineBindPoint, VkPipeline pipeline)
{
	(void)commandBuffer;
	(void)pipelineBindPoint;
	(void)pipeline;
}
VKAPI_ATTR void VKAPI_CALL vkCmdBlitImage(VkCommandBuffer commandBuffer,
	VkImage srcImage, VkImageLayout srcImageLayout, VkImage dstImage,
	VkImageLayout dstImageLayout, uint32_t regionCount,
	const VkImageBlit *pRegions, VkFilter filter)
{
	(void)commandBuffer;
	(void)srcImage;
	(void)srcImageLayout;
	(void)dstImage;
	(void)dstImageLayout;
	(void)regionCount;
	(void)pRegions;
	(void)filter;
}
VKAPI_ATTR void VKAPI_CALL vkCmdCopyBufferToImage(VkCommandBuffer commandBuffer,
	VkBuffer srcBuffer, VkImage dstImage, VkImageLayout dstImageLayout,
	uint32_t regionCount, const VkBufferImageCopy *pRegions)
{
	(void)commandBuffer;
	(void)srcBuffer;
	(void)dstImage;
	(void)dstImageLayout;
	(void)regionCount;
	(void)pRegions;
}
VKAPI_ATTR void VKAPI_CALL vkCmdCopyImageToBuffer(VkCommandBuffer commandBuffer,
	VkImage srcImage, VkImageLayout srcImageLayout, VkBuffer dstBuffer,
	uint32_t regionCount, const VkBufferImageCopy *pRegions)
{
	(void)commandBuffer;
	(void)srcImage;
	(void)srcImageLayout;
	(void)dstBuffer;
	(void)regionCount;
	(void)pRegions;
}
VKAPI_ATTR void VKAPI_CALL vkCmdDraw(VkCommandBuffer commandBuffer,
	uint32_t vertexCount, uint32_t instanceCount, uint32_t firstVertex,
	uint32_t firstInstance)
{
	(void)commandBuffer;
	(void)vertexCount;
	(void)instanceCount;
	(void)firstVertex;
	(void)firstInstance;
}
VKAPI_ATTR void VKAPI_CALL vkCmdEndRenderPass(VkCommandBuffer commandBuffer)
{
	(void)commandBuffer;
}
VKAPI_ATTR void VKAPI_CALL vkCmdPipelineBarrier(VkCommandBuffer commandBuffer,
	VkPipelineStageFlags srcStageMask, VkPipelineStageFlags dstStageMask,
	VkDependencyFlags dependencyFlags, uint32_t memoryBarrierCount,
	const VkMemoryBarrier *pMemoryBarriers, uint32_t bufferMemoryBarrierCount,
	const VkBufferMemoryBarrier *pBufferMemoryBarriers,
	uint32_t imageMemoryBarrierCount,
	const VkImageMemoryBarrier *pImageMemoryBarriers)
{
	(void)commandBuffer;
	(void)srcStageMask;
	(void)dstStageMask;
	(void)dependencyFlags;
	(void)memoryBarrierCount;
	(void)pMemoryBarriers;
	(void)bufferMemoryBarrierCount;
	(void)pBufferMemoryBarriers;
	(void)imageMemoryBarrierCount;
	(void)pImageMemoryBarriers;
}
VKAPI_ATTR void VKAPI_CALL vkCmdPushConstants(VkCommandBuffer commandBuffer,
	VkPipelineLayout layout, VkShaderStageFlags stageFlags, uint32_t offset,
	uint32_t size, const void *pValues)
{
	(void)commandBuffer;
	(void)layout;
	(void)stageFlags;
	(void)offset;
	(void)size;
	(void)pValues;
}
VKAPI_ATTR void VKAPI_CALL vkCmdSetScissor(VkCommandBuffer commandBuffer,
	uint32_t firstScissor, uint32_t scissorCount, const VkRect2D *pScissors)
{
	(void)commandBuffer;
	(void)firstScissor;
	(void)scissorCount;
	(void)pScissors;
}
VKAPI_ATTR void VKAPI_CALL vkCmdSetViewport(VkCommandBuffer commandBuffer,
	uint32_t firstViewport, uint32_t viewportCount,
	const VkViewport *pViewports)
{
	(void)commandBuffer;
	(void)firstViewport;
	(void)viewportCount;
	(void)pViewports;
}
VKAPI_ATTR VkResult VKAPI_CALL vkCreateBuffer(VkDevice device,
	const VkBufferCreateInfo *pCreateInfo,
	const VkAllocationCallbacks *pAllocator, VkBuffer *pBuffer)
{
	(void)device;
	(void)pCreateInfo;
	(void)pAllocator;
	(void)pBuffer;
	return VK_SUCCESS;
}
VKAPI_ATTR VkResult VKAPI_CALL vkCreateCommandPool(VkDevice device,
	const VkCommandPoolCreateInfo *pCreateInfo,
	const VkAllocationCallbacks *pAllocator, VkCommandPool *pCommandPool)
{
	(void)device;
	(void)pCreateInfo;
	(void)pAllocator;
	(void)pCommandPool;
	return VK_SUCCESS;
}
VKAPI_ATTR VkResult VKAPI_CALL vkCreateDescriptorPool(VkDevice device,
	const VkDescriptorPoolCreateInfo *pCreateInfo,
	const VkAllocationCallbacks *pAllocator, VkDescriptorPool *pDescriptorPool)
{
	(void)device;
	(void)pCreateInfo;
	(void)pAllocator;
	(void)pDescriptorPool;
	return VK_SUCCESS;
}
VKAPI_ATTR VkResult VKAPI_CALL vkCreateDescriptorSetLayout(VkDevice device,
	const VkDescriptorSetLayoutCreateInfo *pCreateInfo,
	const VkAllocationCallbacks *pAllocator, VkDescriptorSetLayout *pSetLayout)
{
	(void)device;
	(void)pCreateInfo;
	(void)pAllocator;
	(void)pSetLayout;
	return VK_SUCCESS;
}
VKAPI_ATTR VkResult VKAPI_CALL vkCreateDevice(VkPhysicalDevice physicalDevice,
	const VkDeviceCreateInfo *pCreateInfo,
	const VkAllocationCallbacks *pAllocator, VkDevice *pDevice)
{
	(void)physicalDevice;
	(void)pCreateInfo;
	(void)pAllocator;
	(void)pDevice;
	return VK_SUCCESS;
}
VKAPI_ATTR VkResult VKAPI_CALL vkCreateFence(VkDevice device,
	const VkFenceCreateInfo *pCreateInfo,
	const VkAllocationCallbacks *pAllocator, VkFence *pFence)
{
	(void)device;
	(void)pCreateInfo;
	(void)pAllocator;
	(void)pFence;
	return VK_SUCCESS;
}
VKAPI_ATTR VkResult VKAPI_CALL vkCreateFramebuffer(VkDevice device,
	const VkFramebufferCreateInfo *pCreateInfo,
	const VkAllocationCallbacks *pAllocator, VkFramebuffer *pFramebuffer)
{
	(void)device;
	(void)pCreateInfo;
	(void)pAllocator;
	(void)pFramebuffer;
	return VK_SUCCESS;
}
VKAPI_ATTR VkResult VKAPI_CALL vkCreateGraphicsPipelines(VkDevice device,
	VkPipelineCache pipelineCache, uint32_t createInfoCount,
	const VkGraphicsPipelineCreateInfo *pCreateInfos,
	const VkAllocationCallbacks *pAllocator, VkPipeline *pPipelines)
{
	(void)device;
	(void)pipelineCache;
	(void)createInfoCount;
	(void)pCreateInfos;
	(void)pAllocator;
	(void)pPipelines;
	return VK_SUCCESS;
}
VKAPI_ATTR VkResult VKAPI_CALL vkCreateImage(VkDevice device,
	const VkImageCreateInfo *pCreateInfo,
	const VkAllocationCallbacks *pAllocator, VkImage *pImage)
{
	(void)device;
	(void)pCreateInfo;
	(void)pAllocator;
	(void)pImage;
	return VK_SUCCESS;
}
VKAPI_ATTR VkResult VKAPI_CALL vkCreateImageView(VkDevice device,
	const VkImageViewCreateInfo *pCreateInfo,
	const VkAllocationCallbacks *pAllocator, VkImageView *pView)
{
	(void)device;
	(void)pCreateInfo;
	(void)pAllocator;
	(void)pView;
	return VK_SUCCESS;
}
VKAPI_ATTR VkResult VKAPI_CALL vkCreateInstance(
	const VkInstanceCreateInfo *pCreateInfo,
	const VkAllocationCallbacks *pAllocator, VkInstance *pInstance)
{
	(void)pCreateInfo;
	(void)pAllocator;
	(void)pInstance;
	return VK_SUCCESS;
}
VKAPI_ATTR VkResult VKAPI_CALL vkCreatePipelineLayout(VkDevice device,
	const VkPipelineLayoutCreateInfo *pCreateInfo,
	const VkAllocationCallbacks *pAllocator, VkPipelineLayout *pPipelineLayout)
{
	(void)device;
	(void)pCreateInfo;
	(void)pAllocator;
	(void)pPipelineLayout;
	return VK_SUCCESS;
}
VKAPI_ATTR VkResult VKAPI_CALL vkCreateRenderPass(VkDevice device,
	const VkRenderPassCreateInfo *pCreateInfo,
	const VkAllocationCallbacks *pAllocator, VkRenderPass *pRenderPass)
{
	(void)device;
	(void)pCreateInfo;
	(void)pAllocator;
	(void)pRenderPass;
	return VK_SUCCESS;
}
VKAPI_ATTR VkResult VKAPI_CALL vkCreateSampler(VkDevice device,
	const VkSamplerCreateInfo *pCreateInfo,
	const VkAllocationCallbacks *pAllocator, VkSampler *pSampler)
{
	(void)device;
	(void)pCreateInfo;
	(void)pAllocator;
	(void)pSampler;
	return VK_SUCCESS;
}
VKAPI_ATTR VkResult VKAPI_CALL vkCreateSamplerYcbcrConversion(VkDevice device,
	const VkSamplerYcbcrConversionCreateInfo *pCreateInfo,
	const VkAllocationCallbacks *pAllocator,
	VkSamplerYcbcrConversion *pYcbcrConversion)
{
	(void)device;
	(void)pCreateInfo;
	(void)pAllocator;
	(void)pYcbcrConversion;
	return VK_SUCCESS;
}
VKAPI_ATTR VkResult VKAPI_CALL vkCreateSemaphore(VkDevice device,
	const VkSemaphoreCreateInfo *pCreateInfo,
	const VkAllocationCallbacks *pAllocator, VkSemaphore *pSemaphore)
{
	(void)device;
	(void)pCreateInfo;
	(void)pAllocator;
	(void)pSemaphore;
	return VK_SUCCESS;
}
VKAPI_ATTR VkResult VKAPI_CALL vkCreateShaderModule(VkDevice device,
	const VkShaderModuleCreateInfo *pCreateInfo,
	const VkAllocationCallbacks *pAllocator, VkShaderModule *pShaderModule)
{
	(void)device;
	(void)pCreateInfo;
	(void)pAllocator;
	(void)pShaderModule;
	return VK_SUCCESS;
}
VKAPI_ATTR void VKAPI_CALL vkDestroyBuffer(VkDevice device, VkBuffer buffer,
	const VkAllocationCallbacks *pAllocator)
{
	(void)device;
	(void)buffer;
	(void)pAllocator;
}
VKAPI_ATTR void VKAPI_CALL vkDestroyCommandPool(VkDevice device,
	VkCommandPool commandPool, const VkAllocationCallbacks *pAllocator)
{
	(void)device;
	(void)commandPool;
	(void)pAllocator;
}
VKAPI_ATTR void VKAPI_CALL vkDestroyDescriptorPool(VkDevice device,
	VkDescriptorPool descriptorPool, const VkAllocationCallbacks *pAllocator)
{
	(void)device;
	(void)descriptorPool;
	(void)pAllocator;
}
VKAPI_ATTR void VKAPI_CALL vkDestroyDescriptorSetLayout(VkDevice device,
	VkDescriptorSetLayout descriptorSetLayout,
	const VkAllocationCallbacks *pAllocator)
{
	(void)device;
	(void)descriptorSetLayout;
	(void)pAllocator;
}
VKAPI_ATTR void VKAPI_CALL vkDestroyDevice(VkDevice device,
	const VkAllocationCallbacks *pAllocator)
{
	(void)device;
	(void)pAllocator;
}
VKAPI_ATTR void VKAPI_CALL vkDestroyFence(VkDevice device, VkFence fence,
	const VkAllocationCallbacks *pAllocator)
{
	(void)device;
	(void)fence;
	(void)pAllocator;
}
VKAPI_ATTR void VKAPI_CALL vkDestroyFramebuffer(VkDevice device,
	VkFramebuffer framebuffer, const VkAllocationCallbacks *pAllocator)
{
	(void)device;
	(void)framebuffer;
	(void)pAllocator;
}
VKAPI_ATTR void VKAPI_CALL vkDestroyInstance(VkInstance instance,
	const VkAllocationCallbacks *pAllocator)
{
	(void)instance;
	(void)pAllocator;
}
VKAPI_ATTR void VKAPI_CALL vkDestroyPipeline(VkDevice device,
	VkPipeline pipeline, const VkAllocationCallbacks *pAllocator)
{
	(void)device;
	(void)pipeline;
	(void)pAllocator;
}
VKAPI_ATTR void VKAPI_CALL vkDestroyPipelineLayout(VkDevice device,
	VkPipelineLayout pipelineLayout, const VkAllocationCallbacks *pAllocator)
{
	(void)device;
	(void)pipelineLayout;
	(void)pAllocator;
}
VKAPI_ATTR void VKAPI_CALL vkDestroyRenderPass(VkDevice device,
	VkRenderPass renderPass, const VkAllocationCallbacks *pAllocator)
{
	(void)device;
	(void)renderPass;
	(void)pAllocator;
}
VKAPI_ATTR void VKAPI_CALL vkDestroySampler(VkDevice device, VkSampler sampler,
	const VkAllocationCallbacks *pAllocator)
{
	(void)device;
	(void)sampler;
	(void)pAllocator;
}
VKAPI_ATTR void VKAPI_CALL vkDestroySamplerYcbcrConversion(VkDevice device,
	VkSamplerYcbcrConversion ycbcrConversion,
	const VkAllocationCallbacks *pAllocator)
{
	(void)device;
	(void)ycbcrConversion;
	(void)pAllocator;
}
VKAPI_ATTR void VKAPI_CALL vkDestroySemaphore(VkDevice device,
	VkSemaphore semaphore, const VkAllocationCallbacks *pAllocator)
{
	(void)device;
	(void)semaphore;
	(void)pAllocator;
}
VKAPI_ATTR void VKAPI_CALL vkDestroyShaderModule(VkDevice device,
	VkShaderModule shaderModule, const VkAllocationCallbacks *pAllocator)
{
	(void)device;
	(void)shaderModule;
	(void)pAllocator;
}
VKAPI_ATTR VkResult VKAPI_CALL vkEndCommandBuffer(VkCommandBuffer commandBuffer)
{
	(void)commandBuffer;
	return VK_SUCCESS;
}
VKAPI_ATTR VkResult VKAPI_CALL vkEnumerateDeviceExtensionProperties(
	VkPhysicalDevice physicalDevice, const char *pLayerName,
	uint32_t *pPropertyCount, VkExtensionProperties *pProperties)
{
	(void)physicalDevice;
	(void)pLayerName;
	(void)pPropertyCount;
	(void)pProperties;
	return VK_SUCCESS;
}
VKAPI_ATTR VkResult VKAPI_CALL vkEnumeratePhysicalDevices(VkInstance instance,
	uint32_t *pPhysicalDeviceCount, VkPhysicalDevice *pPhysicalDevices)
{
	(void)instance;
	(void)pPhysicalDeviceCount;
	(void)pPhysicalDevices;
	return VK_SUCCESS;
}
VKAPI_ATTR VkResult VKAPI_CALL vkFreeDescriptorSets(VkDevice device,
	VkDescriptorPool descriptorPool, uint32_t descriptorSetCount,
	const VkDescriptorSet *pDescriptorSets)
{
	(void)device;
	(void)descriptorPool;
	(void)descriptorSetCount;
	(void)pDescriptorSets;
	return VK_SUCCESS;
}
VKAPI_ATTR void VKAPI_CALL vkGetBufferMemoryRequirements(VkDevice device,
	VkBuffer buffer, VkMemoryRequirements *pMemoryRequirements)
{
	(void)device;
	(void)buffer;
	(void)pMemoryRequirements;
}
VKAPI_ATTR PFN_vkVoidFunction VKAPI_CALL vkGetDeviceProcAddr(VkDevice device,
	const char *pName)
{
	(void)device;
	(void)pName;
	return NULL;
}
VKAPI_ATTR void VKAPI_CALL vkGetDeviceQueue(VkDevice device,
	uint32_t queueFamilyIndex, uint32_t queueIndex, VkQueue *pQueue)
{
	(void)device;
	(void)queueFamilyIndex;
	(void)queueIndex;
	(void)pQueue;
}
VKAPI_ATTR void VKAPI_CALL vkGetImageMemoryRequirements(VkDevice device,
	VkImage image, VkMemoryRequirements *pMemoryRequirements)
{
	(void)device;
	(void)image;
	(void)pMemoryRequirements;
}
VKAPI_ATTR void VKAPI_CALL vkGetImageMemoryRequirements2(VkDevice device,
	const VkImageMemoryRequirementsInfo2 *pInfo,
	VkMemoryRequirements2 *pMemoryRequirements)
{
	(void)device;
	(void)pInfo;
	(void)pMemoryRequirements;
}
VKAPI_ATTR void VKAPI_CALL vkGetPhysicalDeviceFeatures2(
	VkPhysicalDevice physicalDevice, VkPhysicalDeviceFeatures2 *pFeatures)
{
	(void)physicalDevice;
	(void)pFeatures;
}
VKAPI_ATTR void VKAPI_CALL vkGetPhysicalDeviceFormatProperties(
	VkPhysicalDevice physicalDevice, VkFormat format,
	VkFormatProperties *pFormatProperties)
{
	(void)physicalDevice;
	(void)format;
	(void)pFormatProperties;
}
VKAPI_ATTR void VKAPI_CALL vkGetPhysicalDeviceFormatProperties2(
	VkPhysicalDevice physicalDevice, VkFormat format,
	VkFormatProperties2 *pFormatProperties)
{
	(void)physicalDevice;
	(void)format;
	(void)pFormatProperties;
}
VKAPI_ATTR void VKAPI_CALL vkGetPhysicalDeviceMemoryProperties(
	VkPhysicalDevice physicalDevice,
	VkPhysicalDeviceMemoryProperties *pMemoryProperties)
{
	(void)physicalDevice;
	(void)pMemoryProperties;
}
VKAPI_ATTR void VKAPI_CALL vkGetPhysicalDeviceProperties2(
	VkPhysicalDevice physicalDevice, VkPhysicalDeviceProperties2 *pProperties)
{
	(void)physicalDevice;
	(void)pProperties;
}
VKAPI_ATTR void VKAPI_CALL vkGetPhysicalDeviceQueueFamilyProperties(
	VkPhysicalDevice physicalDevice, uint32_t *pQueueFamilyPropertyCount,
	VkQueueFamilyProperties *pQueueFamilyProperties)
{
	(void)physicalDevice;
	(void)pQueueFamilyPropertyCount;
	(void)pQueueFamilyProperties;
}
VKAPI_ATTR VkResult VKAPI_CALL vkInvalidateMappedMemoryRanges(VkDevice device,
	uint32_t memoryRangeCount, const VkMappedMemoryRange *pMemoryRanges)
{
	(void)device;
	(void)memoryRangeCount;
	(void)pMemoryRanges;
	return VK_SUCCESS;
}
VKAPI_ATTR VkResult VKAPI_CALL vkMapMemory(VkDevice device,
	VkDeviceMemory memory, VkDeviceSize offset, VkDeviceSize size,
	VkMemoryMapFlags flags, void **ppData)
{
	(void)device;
	(void)memory;
	(void)offset;
	(void)size;
	(void)flags;
	(void)ppData;
	return VK_SUCCESS;
}
VKAPI_ATTR VkResult VKAPI_CALL vkQueueSubmit(VkQueue queue,
	uint32_t submitCount, const VkSubmitInfo *pSubmits, VkFence fence)
{
	(void)queue;
	(void)fence;
	g_vk_submit_calls++;
	g_vk_last_submit_sig_count = (submitCount > 0 && pSubmits) ? pSubmits[0].signalSemaphoreCount : 0u;
	g_vk_last_submit_cmd_count = (submitCount > 0 && pSubmits) ? pSubmits[0].commandBufferCount : 0u;
	return VK_SUCCESS;
}
VKAPI_ATTR VkResult VKAPI_CALL vkResetCommandBuffer(
	VkCommandBuffer commandBuffer, VkCommandBufferResetFlags flags)
{
	(void)commandBuffer;
	(void)flags;
	return VK_SUCCESS;
}
VKAPI_ATTR VkResult VKAPI_CALL vkResetDescriptorPool(VkDevice device,
	VkDescriptorPool descriptorPool, VkDescriptorPoolResetFlags flags)
{
	(void)device;
	(void)descriptorPool;
	(void)flags;
	return VK_SUCCESS;
}
VKAPI_ATTR VkResult VKAPI_CALL vkResetFences(VkDevice device,
	uint32_t fenceCount, const VkFence *pFences)
{
	(void)device;
	(void)fenceCount;
	(void)pFences;
	return VK_SUCCESS;
}
VKAPI_ATTR void VKAPI_CALL vkUnmapMemory(VkDevice device, VkDeviceMemory memory)
{
	(void)device;
	(void)memory;
}
VKAPI_ATTR void VKAPI_CALL vkUpdateDescriptorSets(VkDevice device,
	uint32_t descriptorWriteCount,
	const VkWriteDescriptorSet *pDescriptorWrites, uint32_t descriptorCopyCount,
	const VkCopyDescriptorSet *pDescriptorCopies)
{
	(void)device;
	(void)descriptorWriteCount;
	(void)pDescriptorWrites;
	(void)descriptorCopyCount;
	(void)pDescriptorCopies;
}
VKAPI_ATTR VkResult VKAPI_CALL vkWaitForFences(VkDevice device,
	uint32_t fenceCount, const VkFence *pFences, VkBool32 waitAll,
	uint64_t timeout)
{
	(void)device;
	(void)waitAll;
	(void)timeout;
	g_vk_wait_fences_calls++;
	g_vk_last_waited_fence = (fenceCount > 0 && pFences) ? pFences[0] : VK_NULL_HANDLE;
	return VK_SUCCESS;
}

/* ---------------- test helpers ---------------- */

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

static float bits_to_f32(uint32_t bits)
{
	float f = 0.0f;
	memcpy(&f, &bits, sizeof(f));
	return f;
}

static void check_f32_to_f16(uint32_t bits, uint16_t expected,
	const char *label)
{
	uint16_t got = f32_to_f16(bits_to_f32(bits));
	g_checks++;
	if (got != expected) {
		g_failures++;
		fprintf(stderr,
			"FAIL f32_to_f16 %s: bits=0x%08x got=0x%04x expected=0x%04x\n",
			label, bits, got, expected);
	}
}

/* ---------------- fourcc helpers ---------------- */

static void test_fourcc_to_vk(void)
{
	static const struct {
		uint32_t fourcc;
		VkFormat expected;
	} k_cases[] = {
		{ DRM_FORMAT_ARGB8888, VK_FORMAT_B8G8R8A8_UNORM },
		{ DRM_FORMAT_XRGB8888, VK_FORMAT_B8G8R8A8_UNORM },
		{ DRM_FORMAT_ABGR8888, VK_FORMAT_R8G8B8A8_UNORM },
		{ DRM_FORMAT_XBGR8888, VK_FORMAT_R8G8B8A8_UNORM },
		{ DRM_FORMAT_ABGR2101010, VK_FORMAT_A2B10G10R10_UNORM_PACK32 },
		{ DRM_FORMAT_XBGR2101010, VK_FORMAT_A2B10G10R10_UNORM_PACK32 },
		{ DRM_FORMAT_ARGB2101010, VK_FORMAT_A2R10G10B10_UNORM_PACK32 },
		{ DRM_FORMAT_XRGB2101010, VK_FORMAT_A2R10G10B10_UNORM_PACK32 },
		{ DRM_FORMAT_ABGR16161616F, VK_FORMAT_R16G16B16A16_SFLOAT },
		{ DRM_FORMAT_XBGR16161616F, VK_FORMAT_R16G16B16A16_SFLOAT },
		{ DRM_FORMAT_RGB565, VK_FORMAT_R5G6B5_UNORM_PACK16 },
		{ DRM_FORMAT_R8, VK_FORMAT_R8_UNORM },
		{ DRM_FORMAT_GR88, VK_FORMAT_R8G8_UNORM },
		{ DRM_FORMAT_NV12, VK_FORMAT_G8_B8R8_2PLANE_420_UNORM },
		{ DRM_FORMAT_NV21, VK_FORMAT_G8_B8R8_2PLANE_420_UNORM },
		{ DRM_FORMAT_NV16, VK_FORMAT_G8_B8R8_2PLANE_422_UNORM },
		{ DRM_FORMAT_YUV420, VK_FORMAT_G8_B8_R8_3PLANE_420_UNORM },
		{ DRM_FORMAT_YVU420, VK_FORMAT_G8_B8_R8_3PLANE_420_UNORM },
		{ DRM_FORMAT_YUV422, VK_FORMAT_G8_B8_R8_3PLANE_422_UNORM },
		{ DRM_FORMAT_YUV444, VK_FORMAT_G8_B8_R8_3PLANE_444_UNORM },
		{ DRM_FORMAT_P010,
			VK_FORMAT_G10X6_B10X6R10X6_2PLANE_420_UNORM_3PACK16 },
		{ DRM_FORMAT_P016, VK_FORMAT_G16_B16R16_2PLANE_420_UNORM },
	};
	for (size_t i = 0; i < sizeof(k_cases) / sizeof(k_cases[0]); i++) {
		VkFormat got = fourcc_to_vk(k_cases[i].fourcc);
		g_checks++;
		if (got != k_cases[i].expected) {
			g_failures++;
			fprintf(stderr, "FAIL fourcc_to_vk(0x%08x) = %d, expected %d\n",
				k_cases[i].fourcc, (int)got, (int)k_cases[i].expected);
		}
	}

	CHECK(fourcc_to_vk(0u) == VK_FORMAT_UNDEFINED);
	CHECK(fourcc_to_vk(0xdeadbeefu) == VK_FORMAT_UNDEFINED);
	CHECK(fourcc_to_vk(DRM_FORMAT_ARGB1555) == VK_FORMAT_UNDEFINED);
}

static void test_fourcc_predicates(void)
{
	static const uint32_t yuv[] = {
		DRM_FORMAT_NV12,
		DRM_FORMAT_NV21,
		DRM_FORMAT_NV16,
		DRM_FORMAT_YUV420,
		DRM_FORMAT_YVU420,
		DRM_FORMAT_YUV422,
		DRM_FORMAT_YUV444,
		DRM_FORMAT_P010,
		DRM_FORMAT_P016,
	};
	static const uint32_t rgb[] = {
		0u,
		0xdeadbeefu,
		DRM_FORMAT_ARGB8888,
		DRM_FORMAT_XRGB8888,
		DRM_FORMAT_ABGR8888,
		DRM_FORMAT_XBGR8888,
		DRM_FORMAT_ARGB2101010,
		DRM_FORMAT_XRGB2101010,
		DRM_FORMAT_ABGR16161616F,
		DRM_FORMAT_RGB565,
		DRM_FORMAT_R8,
		DRM_FORMAT_GR88,
		DRM_FORMAT_ARGB1555,
	};

	for (size_t i = 0; i < sizeof(yuv) / sizeof(yuv[0]); i++) {
		CHECK(fourcc_is_yuv(yuv[i]) == 1);
	}
	for (size_t i = 0; i < sizeof(rgb) / sizeof(rgb[0]); i++) {
		CHECK(fourcc_is_yuv(rgb[i]) == 0);
	}

	CHECK(fourcc_swaps_chroma(DRM_FORMAT_NV21) == 1u);
	CHECK(fourcc_swaps_chroma(DRM_FORMAT_YVU420) == 1u);
	CHECK(fourcc_swaps_chroma(DRM_FORMAT_NV12) == 0u);
	CHECK(fourcc_swaps_chroma(DRM_FORMAT_YUV420) == 0u);
	CHECK(fourcc_swaps_chroma(DRM_FORMAT_NV16) == 0u);
	CHECK(fourcc_swaps_chroma(DRM_FORMAT_YUV422) == 0u);
	CHECK(fourcc_swaps_chroma(DRM_FORMAT_YUV444) == 0u);
	CHECK(fourcc_swaps_chroma(DRM_FORMAT_P010) == 0u);
	CHECK(fourcc_swaps_chroma(DRM_FORMAT_P016) == 0u);
	CHECK(fourcc_swaps_chroma(DRM_FORMAT_ARGB8888) == 0u);
	CHECK(fourcc_swaps_chroma(0u) == 0u);
}

static void check_siting(uint32_t code, VkChromaLocation ex,
	VkChromaLocation ey)
{
	VkChromaLocation x = VK_CHROMA_LOCATION_MAX_ENUM;
	VkChromaLocation y = VK_CHROMA_LOCATION_MAX_ENUM;
	resolve_ycbcr_siting_xy(code, &x, &y);
	g_checks++;
	if (x != ex || y != ey) {
		g_failures++;
		fprintf(stderr,
			"FAIL resolve_ycbcr_siting_xy(%u) = (%d,%d), expected (%d,%d)\n",
			code, (int)x, (int)y, (int)ex, (int)ey);
	}
}

static void test_ycbcr_resolvers(void)
{
	CHECK(resolve_ycbcr_model(VEIN_YCBCR_MATRIX_BT709, 480u) ==
		VK_SAMPLER_YCBCR_MODEL_CONVERSION_YCBCR_709);
	CHECK(resolve_ycbcr_model(VEIN_YCBCR_MATRIX_BT601, 1080u) ==
		VK_SAMPLER_YCBCR_MODEL_CONVERSION_YCBCR_601);
	CHECK(resolve_ycbcr_model(VEIN_YCBCR_MATRIX_BT2020, 2160u) ==
		VK_SAMPLER_YCBCR_MODEL_CONVERSION_YCBCR_2020);
	CHECK(resolve_ycbcr_model(VEIN_YCBCR_MATRIX_AUTO, 576u) ==
		VK_SAMPLER_YCBCR_MODEL_CONVERSION_YCBCR_601);
	CHECK(resolve_ycbcr_model(VEIN_YCBCR_MATRIX_AUTO, 577u) ==
		VK_SAMPLER_YCBCR_MODEL_CONVERSION_YCBCR_709);
	CHECK(resolve_ycbcr_model(VEIN_YCBCR_MATRIX_AUTO, 0u) ==
		VK_SAMPLER_YCBCR_MODEL_CONVERSION_YCBCR_601);
	CHECK(resolve_ycbcr_model(VEIN_YCBCR_MATRIX_AUTO, 1080u) ==
		VK_SAMPLER_YCBCR_MODEL_CONVERSION_YCBCR_709);
	CHECK(resolve_ycbcr_model(99u, 480u) ==
		VK_SAMPLER_YCBCR_MODEL_CONVERSION_YCBCR_601);
	CHECK(resolve_ycbcr_model(99u, 1080u) ==
		VK_SAMPLER_YCBCR_MODEL_CONVERSION_YCBCR_709);

	CHECK(resolve_ycbcr_range(VEIN_YCBCR_RANGE_FULL) ==
		VK_SAMPLER_YCBCR_RANGE_ITU_FULL);
	CHECK(resolve_ycbcr_range(VEIN_YCBCR_RANGE_NARROW) ==
		VK_SAMPLER_YCBCR_RANGE_ITU_NARROW);
	CHECK(resolve_ycbcr_range(VEIN_YCBCR_RANGE_AUTO) ==
		VK_SAMPLER_YCBCR_RANGE_ITU_NARROW);
	CHECK(resolve_ycbcr_range(99u) == VK_SAMPLER_YCBCR_RANGE_ITU_NARROW);

	check_siting(VEIN_YCBCR_SITING_AUTO, VK_CHROMA_LOCATION_COSITED_EVEN,
		VK_CHROMA_LOCATION_COSITED_EVEN);
	check_siting(VEIN_YCBCR_SITING_COSITED_COSITED,
		VK_CHROMA_LOCATION_COSITED_EVEN, VK_CHROMA_LOCATION_COSITED_EVEN);
	check_siting(VEIN_YCBCR_SITING_MIDPOINT_COSITED,
		VK_CHROMA_LOCATION_MIDPOINT, VK_CHROMA_LOCATION_COSITED_EVEN);
	check_siting(VEIN_YCBCR_SITING_COSITED_MIDPOINT,
		VK_CHROMA_LOCATION_COSITED_EVEN, VK_CHROMA_LOCATION_MIDPOINT);
	check_siting(VEIN_YCBCR_SITING_MIDPOINT_MIDPOINT,
		VK_CHROMA_LOCATION_MIDPOINT, VK_CHROMA_LOCATION_MIDPOINT);
	check_siting(5u, VK_CHROMA_LOCATION_COSITED_EVEN,
		VK_CHROMA_LOCATION_COSITED_EVEN);
	check_siting(99u, VK_CHROMA_LOCATION_COSITED_EVEN,
		VK_CHROMA_LOCATION_COSITED_EVEN);
}

static void test_fmt_to_target_idx(void)
{
	CHECK(vk_fmt_to_target_idx(VK_FORMAT_R8G8B8A8_UNORM) == 0);
	CHECK(vk_fmt_to_target_idx(VK_FORMAT_B8G8R8A8_UNORM) == 1);
	CHECK(vk_fmt_to_target_idx(VK_FORMAT_A2B10G10R10_UNORM_PACK32) == 2);
	CHECK(vk_fmt_to_target_idx(VK_FORMAT_A2R10G10B10_UNORM_PACK32) == 3);

	CHECK(vk_fmt_to_target_idx(VK_FORMAT_UNDEFINED) == -1);
	CHECK(vk_fmt_to_target_idx(VK_FORMAT_R16G16B16A16_SFLOAT) == -1);
	CHECK(vk_fmt_to_target_idx(VK_FORMAT_G8_B8R8_2PLANE_420_UNORM) == -1);
	CHECK(vk_fmt_to_target_idx(VK_FORMAT_R5G6B5_UNORM_PACK16) == -1);

	/* Exhaustively verify only the four target formats map into 0..3. */
	for (uint32_t f = 0u; f < 256u; f++) {
		int idx = vk_fmt_to_target_idx((VkFormat)f);
		int expected = -1;
		if (f == (uint32_t)VK_FORMAT_R8G8B8A8_UNORM) {
			expected = 0;
		}
		if (f == (uint32_t)VK_FORMAT_B8G8R8A8_UNORM) {
			expected = 1;
		}
		if (f == (uint32_t)VK_FORMAT_A2B10G10R10_UNORM_PACK32) {
			expected = 2;
		}
		if (f == (uint32_t)VK_FORMAT_A2R10G10B10_UNORM_PACK32) {
			expected = 3;
		}
		g_checks++;
		if (idx != expected) {
			g_failures++;
			fprintf(stderr, "FAIL vk_fmt_to_target_idx(%u) = %d, expected %d\n",
				f, idx, expected);
		}
	}
}

static void test_stale_handles(void)
{
	VkCtx *slot = &g_vk_ctxs[0];
	memset(slot, 0, sizeof(*slot));

	CHECK(vk_mk_h(0u, 0u) == 1u);
	CHECK(vk_mk_h(1u, 0u) == (((uint64_t)1u << 32) | 1u));
	CHECK(vk_mk_h(0x12345678u, 3u) == (((uint64_t)0x12345678u << 32) | 4u));
	CHECK((uint32_t)vk_mk_h(7u, 0xffffffffu) ==
		0u); /* wraps to invalid low word */

	/* Simulate a live context with several capability flags set. */
	slot->gen = 3u;
	slot->in_use = 1u;
	slot->has_dmabuf_import = 1u;
	slot->has_drm_modifier = 1u;
	slot->has_ycbcr = 1u;
	slot->has_ext_sem = 1u;
	slot->has_lut = 1u;
	snprintf(slot->dev_name, sizeof(slot->dev_name), "%s", "MockVKDevice");

	uint64_t old_h = vk_mk_h(3u, 0u);
	CHECK(get_vk(old_h) == slot);
	CHECK(get_vk(0u) == NULL);
	CHECK(get_vk(vk_mk_h(2u, 0u)) == NULL); /* stale generation */
	CHECK(get_vk(vk_mk_h(0u, 0u)) == NULL); /* generation 0 rejected */
	CHECK(get_vk(vk_mk_h(3u, 1u)) == NULL); /* slot not in use */
	CHECK(get_vk(vk_mk_h(3u, MAX_VK_CTXS)) == NULL); /* idx out of range */
	CHECK(get_vk(vk_mk_h(3u, 0xffffffffu)) == NULL); /* wrapped idx 0 */

	uint8_t name[32];
	memset(name, 0xaa, sizeof(name));
	CHECK(vein_vk_has_dmabuf_import(old_h) == 1);
	CHECK(vein_vk_has_ycbcr(old_h) == 1);
	CHECK(vein_vk_has_external_semaphore(old_h) == 1);
	CHECK(vein_vk_has_lut(old_h) == 1);
	CHECK(vein_vk_device_name(old_h, name, sizeof(name)) ==
		(int32_t)strlen("MockVKDevice"));
	CHECK(strcmp((const char *)name, "MockVKDevice") == 0);

	/* Invalid-argument guards on the public context accessors. */
	CHECK(vein_vk_has_dmabuf_import(0u) == 0);
	CHECK(vein_vk_has_ycbcr(0u) == 0);
	CHECK(vein_vk_has_external_semaphore(0u) == 0);
	CHECK(vein_vk_has_lut(0u) == 0);
	CHECK(vein_vk_device_name(0u, name, sizeof(name)) == -1);
	CHECK(vein_vk_device_name(old_h, NULL, sizeof(name)) == -1);
	CHECK(vein_vk_device_name(old_h, name, 0u) == -1);
	memset(name, 0xaa, sizeof(name));
	CHECK(vein_vk_device_name(old_h, name, 4u) == 3);
	CHECK(strcmp((const char *)name, "Moc") == 0);
	memset(name, 0xaa, sizeof(name));
	CHECK(vein_vk_device_name(old_h, name, 1u) == 0);
	CHECK(name[0] == 0u);

	/* Destroy + reuse of the same slot with a new generation. */
	slot->in_use = 0u;
	CHECK(get_vk(old_h) == NULL);
	CHECK(vein_vk_has_dmabuf_import(old_h) == 0);
	CHECK(vein_vk_has_ycbcr(old_h) == 0);
	CHECK(vein_vk_has_external_semaphore(old_h) == 0);
	CHECK(vein_vk_has_lut(old_h) == 0);
	CHECK(vein_vk_device_name(old_h, name, sizeof(name)) == -1);

	slot->gen = 4u;
	slot->in_use = 1u;
	uint64_t new_h = vk_mk_h(4u, 0u);
	CHECK(new_h != old_h);
	CHECK(get_vk(old_h) == NULL);
	CHECK(get_vk(new_h) == slot);
	CHECK(vein_vk_has_dmabuf_import(old_h) == 0);
	CHECK(vein_vk_has_dmabuf_import(new_h) == 1);
	CHECK(vein_vk_has_ycbcr(old_h) == 0);
	CHECK(vein_vk_has_ycbcr(new_h) == 1);
	CHECK(vein_vk_has_external_semaphore(old_h) == 0);
	CHECK(vein_vk_has_external_semaphore(new_h) == 1);
	CHECK(vein_vk_has_lut(old_h) == 0);
	CHECK(vein_vk_has_lut(new_h) == 1);

	/* Target slot stale-generation helper checks. */
	slot->targets[0].gen = 7u;
	slot->targets[0].in_use = 1u;
	uint64_t old_t = vk_mk_h(7u, 0u);
	CHECK(get_target(slot, old_t) == &slot->targets[0]);
	CHECK(get_target(slot, vk_mk_h(6u, 0u)) == NULL);
	CHECK(get_target(slot, 0u) == NULL);
	CHECK(get_target(NULL, old_t) == NULL);
	CHECK(get_target(slot, vk_mk_h(7u, 1u)) == NULL);
	CHECK(get_target(slot, vk_mk_h(7u, MAX_VK_TARGETS - 1u)) == NULL);
	CHECK(get_target(slot, vk_mk_h(7u, MAX_VK_TARGETS)) == NULL);
	slot->targets[0].in_use = 0u;
	CHECK(get_target(slot, old_t) == NULL);
	slot->targets[0].gen = 8u;
	slot->targets[0].in_use = 1u;
	uint64_t new_t = vk_mk_h(8u, 0u);
	CHECK(get_target(slot, old_t) == NULL);
	CHECK(get_target(slot, new_t) == &slot->targets[0]);

	/* Texture slot stale-generation helper checks. */
	slot->texs[0].gen = 9u;
	slot->texs[0].in_use = 1u;
	uint64_t old_x = vk_mk_h(9u, 0u);
	CHECK(get_tex(slot, old_x) == &slot->texs[0]);
	CHECK(get_tex(slot, vk_mk_h(8u, 0u)) == NULL);
	CHECK(get_tex(slot, 0u) == NULL);
	CHECK(get_tex(NULL, old_x) == NULL);
	CHECK(get_tex(slot, vk_mk_h(9u, 1u)) == NULL);
	CHECK(get_tex(slot, vk_mk_h(9u, MAX_VK_TEXS - 1u)) == NULL);
	CHECK(get_tex(slot, vk_mk_h(9u, MAX_VK_TEXS)) == NULL);
	slot->texs[0].in_use = 0u;
	CHECK(get_tex(slot, old_x) == NULL);
	slot->texs[0].gen = 10u;
	slot->texs[0].in_use = 1u;
	uint64_t new_x = vk_mk_h(10u, 0u);
	CHECK(get_tex(slot, old_x) == NULL);
	CHECK(get_tex(slot, new_x) == &slot->texs[0]);

	/* LUT teardown guard: stale/invalid handles are no-ops, live clears fields. */
	memset(slot, 0, sizeof(*slot));
	slot->gen = 5u;
	slot->in_use = 1u;
	slot->dev = (VkDevice)(uintptr_t)0x44;
	slot->has_lut = 1u;
	slot->lut_view = (VkImageView)(uintptr_t)0x11;
	slot->lut_image = (VkImage)(uintptr_t)0x22;
	slot->lut_mem = (VkDeviceMemory)(uintptr_t)0x33;
	slot->lut_size = 17u;
	uint64_t lut_h = vk_mk_h(5u, 0u);

	g_vk_wait_idle_calls = 0;
	g_vk_destroy_image_view_calls = 0;
	g_vk_destroy_image_calls = 0;
	g_vk_free_memory_calls = 0;

	vein_vk_clear_lut(0u);
	vein_vk_clear_lut(vk_mk_h(4u, 0u));
	CHECK(g_vk_wait_idle_calls == 0);
	CHECK(g_vk_destroy_image_view_calls == 0);
	CHECK(g_vk_destroy_image_calls == 0);
	CHECK(g_vk_free_memory_calls == 0);

	vein_vk_clear_lut(lut_h);
	CHECK(g_vk_wait_idle_calls == 1);
	CHECK(g_vk_destroy_image_view_calls == 1);
	CHECK(g_vk_destroy_image_calls == 1);
	CHECK(g_vk_free_memory_calls == 1);
	CHECK(slot->has_lut == 0u);
	CHECK(slot->lut_view == VK_NULL_HANDLE);
	CHECK(slot->lut_image == VK_NULL_HANDLE);
	CHECK(slot->lut_mem == VK_NULL_HANDLE);
	CHECK(slot->lut_size == 0u);

	/* has_lut with NULL handles only waits idle, then clears the flag. */
	slot->has_lut = 1u;
	vein_vk_clear_lut(lut_h);
	CHECK(g_vk_wait_idle_calls == 2);
	CHECK(g_vk_destroy_image_view_calls == 1);
	CHECK(g_vk_destroy_image_calls == 1);
	CHECK(g_vk_free_memory_calls == 1);
	CHECK(slot->has_lut == 0u);

	memset(slot, 0, sizeof(*slot));
}

static void test_f32_to_f16(void)
{
	/* Signed zeros preserve sign. */
	check_f32_to_f16(0x00000000u, 0x0000u, "+0");
	check_f32_to_f16(0x80000000u, 0x8000u, "-0");

	/* Normals. */
	check_f32_to_f16(0x3f800000u, 0x3c00u, "1.0");
	check_f32_to_f16(0xbf800000u, 0xbc00u, "-1.0");
	check_f32_to_f16(0x40200000u, 0x4100u, "2.5");
	check_f32_to_f16(0x3f000000u, 0x3800u, "0.5");
	check_f32_to_f16(0x477fe000u, 0x7bffu, "65504.0");
	check_f32_to_f16(0xc77fe000u, 0xfbffu, "-65504.0");

	/* Subnormals and underflow to signed zero. */
	check_f32_to_f16(0x33800000u, 0x0001u, "2^-24");
	check_f32_to_f16(0xb3800000u, 0x8001u, "-2^-24");
	check_f32_to_f16(0x38000000u, 0x0200u, "2^-15");
	check_f32_to_f16(0x38800000u, 0x0400u, "2^-14");
	check_f32_to_f16(0x387fc000u, 0x03ffu, "max subnormal");
	check_f32_to_f16(0x33000000u, 0x0000u, "2^-25 underflow");
	check_f32_to_f16(0xb3000000u, 0x8000u, "-2^-25 underflow");
	check_f32_to_f16(0x30800000u, 0x0000u, "2^-30 underflow");

	/* Infinities. */
	check_f32_to_f16(0x7f800000u, 0x7c00u, "+Inf");
	check_f32_to_f16(0xff800000u, 0xfc00u, "-Inf");

	/* NaNs keep NaN encoding (exponent all ones, non-zero mantissa). */
	check_f32_to_f16(0x7fc00000u, 0x7e00u, "+qNaN");
	check_f32_to_f16(0xffc00000u, 0xfe00u, "-qNaN");
	check_f32_to_f16(0x7f800001u, 0x7e00u, "+sNaN");
	uint16_t nan_h = f32_to_f16(bits_to_f32(0x7fc00000u));
	CHECK((nan_h & 0x7c00u) == 0x7c00u);
	CHECK((nan_h & 0x03ffu) != 0u);
}

static void test_scanout_sync_and_target_slot_fence(void)
{
	VkCtx *c = &g_vk_ctxs[0];
	memset(c, 0, sizeof(*c));
	c->gen = 9u;
	c->in_use = 1u;
	c->dev = (VkDevice)(uintptr_t)0x55;
	c->queue = (VkQueue)(uintptr_t)0x66;
	c->rp_clear[0] = (VkRenderPass)(uintptr_t)0x77;
	for (uint32_t i = 0; i < VK_FRAME_SLOTS; i++) {
		c->frame_cmds[i] = (VkCommandBuffer)(uintptr_t)(0x100u + i);
		c->frame_fences[i] = (VkFence)(uintptr_t)(0x200u + i);
		c->frame_desc_pools[i] = (VkDescriptorPool)(uintptr_t)(0x300u + i);
	}
	uint64_t ctx_h = vk_mk_h(9u, 0u);

	/* Target 0: offscreen (async nosync keeps frame_pending=1; re-begin waits on last_frame_slot). */
	VkTargetSlot *t0 = &c->targets[0];
	memset(t0, 0, sizeof(*t0));
	t0->gen = 3u;
	t0->in_use = 1u;
	t0->width = 640;
	t0->height = 480;
	t0->fb = (VkFramebuffer)(uintptr_t)0x400;
	t0->is_scanout = 0u;
	t0->dmabuf_fd = -1;
	t0->has_dmabuf_fd = 0u;
	uint64_t t0_h = vk_mk_h(3u, 0u);

	g_vk_wait_fences_calls = 0;
	g_vk_last_waited_fence = VK_NULL_HANDLE;
	g_vk_submit_calls = 0;
	CHECK(vein_vk_begin_frame(ctx_h, t0_h, 0.0f, 0.0f, 0.0f, 1.0f) == 0);
	CHECK(vein_vk_end_frame_nosync(ctx_h, t0_h, -1) == 0);
	CHECK(g_vk_submit_calls == 1);
	CHECK(g_vk_wait_fences_calls == 0);
	CHECK(c->frame_pending[0] == 1u);
	CHECK(t0->has_last_frame == 1u);
	CHECK(t0->last_frame_slot == 0u);

	/* Re-beginning on t0 before the 4-slot ring wraps MUST wait on t0's previous slot fence (slot 0). */
	CHECK(vein_vk_begin_frame(ctx_h, t0_h, 0.0f, 0.0f, 0.0f, 1.0f) == 0);
	CHECK(g_vk_wait_fences_calls == 1);
	CHECK(g_vk_last_waited_fence == c->frame_fences[0]);
	CHECK(c->frame_pending[0] == 0u);
	CHECK(vein_vk_end_frame_nosync(ctx_h, t0_h, -1) == 0);

	/* Target 1: scanout without ext_sem/dmabuf_fd MUST wait on fence before returning to KMS. */
	VkTargetSlot *t1 = &c->targets[1];
	memset(t1, 0, sizeof(*t1));
	t1->gen = 4u;
	t1->in_use = 1u;
	t1->width = 1920;
	t1->height = 1080;
	t1->fb = (VkFramebuffer)(uintptr_t)0x401;
	t1->image = (VkImage)(uintptr_t)0x501;
	t1->is_scanout = 1u;
	t1->dmabuf_fd = 0; /* zero-init guard: has_dmabuf_fd==0 must NOT close or ioctl fd 0 */
	t1->has_dmabuf_fd = 0u;
	uint64_t t1_h = vk_mk_h(4u, 1u);

	g_vk_wait_fences_calls = 0;
	g_vk_last_waited_fence = VK_NULL_HANDLE;
	CHECK(vein_vk_begin_frame(ctx_h, t1_h, 0.0f, 0.0f, 0.0f, 1.0f) == 0);
	CHECK(vein_vk_end_frame_nosync(ctx_h, t1_h, -1) == 0);
	CHECK(g_vk_wait_fences_calls == 1);
	CHECK(g_vk_last_waited_fence == c->frame_fences[2]);
	CHECK(c->frame_pending[2] == 0u);

	/* vk_free_target_slot with has_dmabuf_fd==0 and dmabuf_fd==0 must leave stdin open. */
	vk_free_target_slot(c, t1);
	CHECK(t1->in_use == 0u);
	CHECK(t1->dmabuf_fd == -1);
	CHECK(fcntl(0, F_GETFD) >= 0 || errno != EBADF);

	/* vk_free_target_slot with has_dmabuf_fd==1 closes its dup'd fd cleanly. */
	int pfd[2] = { -1, -1 };
	CHECK(pipe(pfd) == 0);
	memset(t1, 0, sizeof(*t1));
	t1->in_use = 1u;
	t1->dmabuf_fd = pfd[0];
	t1->has_dmabuf_fd = 1u;
	vk_free_target_slot(c, t1);
	CHECK(fcntl(pfd[0], F_GETFD) == -1);
	close(pfd[1]);

	/* Drawing a DMA-BUF texture submits 2 command buffers (acq_cmd + frame_cmd) and closes tex dmabuf_fd safely. */
	for (uint32_t i = 0; i < VK_FRAME_SLOTS; i++) {
		c->frame_acq_cmds[i] = (VkCommandBuffer)(uintptr_t)(0x180u + i);
	}
	c->pipe_tex[0] = (VkPipeline)(uintptr_t)0x600;
	c->pl_tex = (VkPipelineLayout)(uintptr_t)0x601;
	VkTexSlot *tx = &c->texs[0];
	memset(tx, 0, sizeof(*tx));
	tx->gen = 7u;
	tx->in_use = 1u;
	tx->image = (VkImage)(uintptr_t)0x700;
	tx->view = (VkImageView)(uintptr_t)0x701;
	tx->cached_ds = (VkDescriptorSet)(uintptr_t)0x702;
	tx->ycbcr_idx = -1;
	tx->is_dmabuf = 1u;
	tx->has_dmabuf_fd = 0u;
	tx->dmabuf_fd = 0;
	uint64_t tx_h = vk_mk_h(7u, 0u);
	VeinVkPush push;
	memset(&push, 0, sizeof(push));

	g_vk_last_submit_cmd_count = 0u;
	CHECK(vein_vk_begin_frame(ctx_h, t0_h, 0.0f, 0.0f, 0.0f, 1.0f) == 0);
	CHECK(vein_vk_draw_texture(ctx_h, tx_h, &push) == 0);
	CHECK(vein_vk_draw_texture(ctx_h, tx_h, &push) == 0); /* deduplicated */
	CHECK(c->frame_dmabuf_count[c->active_frame_slot] == 1u);
	CHECK(vein_vk_end_frame_nosync(ctx_h, t0_h, -1) == 0);
	CHECK(g_vk_last_submit_cmd_count == 2u);
	CHECK(c->frame_dmabuf_count[c->active_frame_slot] == 0u);

	int tpipe[2] = { -1, -1 };
	CHECK(pipe(tpipe) == 0);
	tx->dmabuf_fd = tpipe[0];
	tx->has_dmabuf_fd = 1u;
	vk_free_texture_slot(c, tx);
	CHECK(fcntl(tpipe[0], F_GETFD) == -1);
	CHECK(tx->has_dmabuf_fd == 0u);
	CHECK(tx->is_dmabuf == 0u);
	close(tpipe[1]);

	memset(c, 0, sizeof(*c));
}

int main(void)
{
	test_fourcc_to_vk();
	test_fourcc_predicates();
	test_ycbcr_resolvers();
	test_fmt_to_target_idx();
	test_stale_handles();
	test_f32_to_f16();
	test_scanout_sync_and_target_slot_fence();

	if (g_failures != 0) {
		fprintf(stderr, "FAILED: %d/%d checks failed\n", g_failures, g_checks);
		return 1;
	}
	printf("OK: %d checks passed (vk helpers + stale handles + f32_to_f16)\n",
		g_checks);
	return 0;
}
