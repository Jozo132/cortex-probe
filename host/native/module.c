// Expose only the Cortex-emu operations used by the shared Module runner.
#define NAPI_VERSION 8
#include <node_api.h>
#include "cortex_emu.h"

static const napi_type_tag machine_tag = {0xd7991e44676e4ca1ULL, 0xabba6021409e6d41ULL};

static void release(napi_env env, void *data, void *hint)
{
	(void)env;
	(void)hint;
	cortex_emu_destroy(data);
}

static napi_value create(napi_env env, napi_callback_info info)
{
	(void)info;
	napi_value object;
	cortex_emu_t *emu = cortex_emu_create();
	if (!emu || napi_create_object(env, &object) != napi_ok ||
	    napi_type_tag_object(env, object, &machine_tag) != napi_ok ||
	    napi_wrap(env, object, emu, release, NULL, NULL) != napi_ok) {
		if (emu) cortex_emu_destroy(emu);
		napi_throw_error(env, NULL, "Cannot allocate native emulator");
		return NULL;
	}
	return object;
}

typedef struct {
	const char *name;
	size_t count;
} operation;

enum opcode {
	DESTROY, CONFIGURE, STOP, LOAD, RESET, STEP, GET_REG, SET_REG,
	READ16, READ32, WRITE8, WRITE16, WRITE32
};

static operation operations[] = {
	[DESTROY] = {"cortex_emu_destroy", 0},
	[CONFIGURE] = {"cortex_emu_configure_memory", 6},
	[STOP] = {"cortex_emu_configure_unimplemented_stop", 1},
	[LOAD] = {"cortex_emu_load_flash", 2},
	[RESET] = {"cortex_emu_reset", 0},
	[STEP] = {"cortex_emu_step", 0},
	[GET_REG] = {"cortex_emu_get_reg", 1},
	[SET_REG] = {"cortex_emu_set_reg", 2},
	[READ16] = {"cortex_emu_read16", 1},
	[READ32] = {"cortex_emu_read32", 1},
	[WRITE8] = {"cortex_emu_write8", 2},
	[WRITE16] = {"cortex_emu_write16", 2},
	[WRITE32] = {"cortex_emu_write32", 2}
};

static napi_value invoke(napi_env env, napi_callback_info info)
{
	napi_value args[8], value;
	size_t count = 8;
	void *data, *pointer;
	bool valid = false;
	uint32_t a[6], result = 0;
	if (napi_get_cb_info(env, info, &count, args, NULL, &data) != napi_ok ||
	    count != ((operation *)data)->count + 1 ||
	    napi_check_object_type_tag(env, args[0], &machine_tag, &valid) != napi_ok || !valid ||
	    napi_unwrap(env, args[0], &pointer) != napi_ok || !pointer) goto invalid;
	for (size_t i = 1; i < count; ++i)
		if (napi_get_value_uint32(env, args[i], &a[i-1]) != napi_ok) goto invalid;
	cortex_emu_t *h = pointer;
	switch ((operation *)data - operations) {
	case DESTROY:
		if (napi_remove_wrap(env, args[0], &pointer) != napi_ok) goto invalid;
		cortex_emu_destroy(h);
		break;
	case CONFIGURE: result = cortex_emu_configure_memory(h,a[0],a[1],a[2],a[3],a[4],a[5]); break;
	case STOP: result = cortex_emu_configure_unimplemented_stop(h,a[0]); break;
	case LOAD: cortex_emu_load_flash(h,a[0],a[1]); break;
	case RESET: cortex_emu_reset(h); break;
	case STEP: result = cortex_emu_step(h); break;
	case GET_REG: result = cortex_emu_get_reg(h,a[0]); break;
	case SET_REG: cortex_emu_set_reg(h,a[0],a[1]); break;
	case READ16: result = cortex_emu_read16(h,a[0]); break;
	case READ32: result = cortex_emu_read32(h,a[0]); break;
	case WRITE8: cortex_emu_write8(h,a[0],a[1]); break;
	case WRITE16: cortex_emu_write16(h,a[0],a[1]); break;
	case WRITE32: cortex_emu_write32(h,a[0],a[1]); break;
	default: goto invalid;
	}
	if (napi_create_uint32(env, result, &value) == napi_ok) return value;
invalid:
	napi_throw_type_error(env, NULL, "Invalid native emulator handle or arguments");
	return NULL;
}

NAPI_MODULE_INIT()
{
	napi_property_descriptor props[1 + sizeof operations / sizeof *operations] = {
		{.utf8name = "cortex_emu_create", .method = create}
	};
	for (size_t i = 0; i < sizeof operations / sizeof *operations; ++i) {
		props[i+1].utf8name = operations[i].name;
		props[i+1].method = invoke;
		props[i+1].data = operations+i;
	}
	if (napi_define_properties(env, exports, sizeof props / sizeof *props, props) != napi_ok)
		return NULL;
	return exports;
}
