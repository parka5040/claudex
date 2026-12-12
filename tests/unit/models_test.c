#include "test.h"
#include "models.h"

#include <stdio.h>
#include <stdlib.h>

static int load(const char *json) { return models_catalog_load(json, strlen(json)); }
static int load_file(const char *path) {
    FILE *f = fopen(path, "rb");
    if (!f) return -1;
    char data[8192];
    size_t n = fread(data, 1, sizeof data, f);
    fclose(f);
    return models_catalog_load(data, n);
}
static int load_fixture(void) { return load_file("tests/fixtures/models-2026-10-03.json"); }
static int load_today(void) { return load_file("tests/fixtures/models-2026-10-29.json"); }
static int load_nov17(void) { return load_file("tests/fixtures/models-2026-11-17.json"); }
static int load_dec11(void) { return load_file("tests/fixtures/models-2026-12-11.json"); }
static void resolves(const char *name, const char *slug, const char *effort) {
    model_sel_t m = {0};
    int rc = model_resolve(name, NULL, &m);
    CHECK_INT(rc, MODEL_OK);
    if (rc != MODEL_OK) return;
    CHECK_STR(m.slug, slug);
    CHECK_STR(m.effort, effort);
    CHECK_STR(m.wire_effort, effort);
}
static void sends(const char *name, const char *slug, const char *effort, const char *wire) {
    model_sel_t m = {0};
    int rc = model_resolve(name, NULL, &m);
    CHECK_INT(rc, MODEL_OK);
    if (rc != MODEL_OK) return;
    CHECK_STR(m.slug, slug);
    CHECK_STR(m.effort, effort);
    CHECK_STR(m.wire_effort, wire);
}

TEST(fallback_and_aliases) {
    models_view_t v;
    models_view(&v);
    CHECK_INT(v.from_backend, 0);
    resolves("luna", "gpt-6-luna", "low");
    resolves("gpt-luna", "gpt-6-luna", "low");
    resolves("gpt-5.6-luna", "gpt-6-luna", "low");
    resolves("gpt-6-luna", "gpt-6-luna", "low");
    resolves("gpt-sol", "gpt-6.2-sol", "high");
    resolves("gpt-5.6-sol", "gpt-6.2-sol", "high");
    resolves("gpt-6-sol", "gpt-6.2-sol", "high");
    resolves("gpt-6.1-sol", "gpt-6.2-sol", "high");
    resolves("gpt-6.2-sol", "gpt-6.2-sol", "high");
    resolves("gpt-astra", "gpt-6.3-astra", "xhigh");
    resolves("gpt-6-astra", "gpt-6.3-astra", "xhigh");
    resolves("gpt-6.2-astra", "gpt-6.3-astra", "xhigh");
    resolves("gpt-6.3-astra", "gpt-6.3-astra", "xhigh");
    resolves("gpt-terra", "gpt-6.1-terra", "medium");
    resolves("gpt-5.6-terra", "gpt-6.1-terra", "medium");
    resolves("gpt-6.1-terra", "gpt-6.1-terra", "medium");
    resolves("terra", "gpt-6.1-terra", "medium");
    CHECK_STR(v.family[3], "gpt-6.1-terra");
    CHECK_INT(v.current[3], 1);
    models_mark_rejected("gpt-6.3-astra");
    models_view(&v);
    CHECK_INT(v.current[2], 0);
    resolves("astra", "gpt-6.2-sol", "high");
    models_mark_rejected("gpt-6.2-sol");
    model_sel_t m;
    CHECK_INT(model_resolve("astra", NULL, &m), MODEL_E_UNAVAILABLE);
    resolves("terra", "gpt-6.1-terra", "medium");
    char names[4][MODEL_SLUG_MAX];
    CHECK_INT(models_list(names, 4), 2);
    CHECK_STR(names[0], "gpt-6-luna");
    CHECK_STR(names[1], "gpt-6.1-terra");
    models_mark_rejected("gpt-6.1-terra");
    CHECK_INT(model_resolve("terra", NULL, &m), MODEL_E_UNAVAILABLE);
    resolves("luna", "gpt-6-luna", "low");
}

/* 2026-10-03: only gpt-5.6-terra is listed, so terra is not current and uses sol. */
TEST(today_catalog_and_list) {
    CHECK_INT(load_fixture(), 0);
    models_view_t v;
    models_view(&v);
    CHECK_INT(v.from_backend, 1);
    CHECK(v.loaded_at > 0);
    CHECK_STR(v.family[0], "gpt-6-luna");
    CHECK_STR(v.family[1], "gpt-6.1-sol");
    CHECK_STR(v.family[2], "gpt-6-astra");
    CHECK_STR(v.family[3], "gpt-6.1-sol");
    CHECK_INT(v.current[0], 1); CHECK_INT(v.current[1], 1);
    CHECK_INT(v.current[2], 1); CHECK_INT(v.current[3], 0);
    char names[4][MODEL_SLUG_MAX];
    CHECK_INT(models_list(names, 4), 3);
    CHECK_STR(names[0], "gpt-6-luna");
    CHECK_STR(names[1], "gpt-6.1-sol");
    CHECK_STR(names[2], "gpt-6-astra");
    CHECK_INT(models_list(names, 1), 3);
    resolves("gpt-5.6-terra", "gpt-6.1-sol", "high");
}

TEST(new_generation_and_version_order) {
    CHECK_INT(load("{\"models\":[{\"slug\":\"gpt-6.1-luna\",\"visibility\":\"list\",\"supported_in_api\":true},"
                   "{\"slug\":\"gpt-6-luna\",\"visibility\":\"list\",\"supported_in_api\":true},"
                   "{\"slug\":\"gpt-6.1-sol\",\"visibility\":\"list\",\"supported_in_api\":true}]}"), 0);
    resolves("luna", "gpt-6.1-luna", "low");
    CHECK_INT(load("{\"models\":[{\"slug\":\"gpt-7-sol\",\"visibility\":\"list\",\"supported_in_api\":true},"
                   "{\"slug\":\"gpt-6-luna\",\"visibility\":\"list\",\"supported_in_api\":true},"
                   "{\"slug\":\"gpt-6-astra\",\"visibility\":\"list\",\"supported_in_api\":true}]}"), 0);
    models_view_t v; models_view(&v);
    CHECK_INT(v.current[0], 0); CHECK_INT(v.current[1], 1);
    CHECK_INT(v.current[2], 0); CHECK_INT(v.current[3], 0);
    resolves("gpt-luna", "gpt-7-sol", "high");
    sends("gpt-luna@ultra", "gpt-7-sol", "ultra", "max"); /* deprecated luna takes sol's effort rules */
    resolves("gpt-astra", "gpt-7-sol", "high");
    resolves("gpt-terra", "gpt-7-sol", "high");
}

TEST(deprecated_family_uses_a_listed_sol_when_available) {
    CHECK_INT(load("{\"models\":[{\"slug\":\"gpt-7-luna\",\"visibility\":\"list\",\"supported_in_api\":true},"
                   "{\"slug\":\"gpt-6-sol\",\"visibility\":\"list\",\"supported_in_api\":true},"
                   "{\"slug\":\"gpt-6-astra\",\"visibility\":\"list\",\"supported_in_api\":true}]}"), 0);
    models_view_t v; models_view(&v);
    CHECK_INT(v.current[0], 1); CHECK_INT(v.current[1], 0); CHECK_INT(v.current[2], 0);
    resolves("sol", "gpt-6-sol", "high");
    resolves("astra", "gpt-6-sol", "high");
    resolves("terra", "gpt-6-sol", "high");
}

TEST(hidden_rows_do_not_change_generation_or_rank) {
    CHECK_INT(load("{\"models\":[{\"slug\":\"gpt-8-sol\",\"priority\":1,\"visibility\":\"hide\",\"supported_in_api\":true},"
                   "{\"slug\":\"gpt-8-luna\",\"priority\":2,\"visibility\":\"list\",\"supported_in_api\":false},"
                   "{\"slug\":\"gpt-6-sol\",\"priority\":99,\"visibility\":\"list\",\"supported_in_api\":true},"
                   "{\"slug\":\"gpt-6.1-sol\",\"priority\":200,\"visibility\":\"list\",\"supported_in_api\":true}]}"), 0);
    resolves("sol", "gpt-6.1-sol", "high");
    resolves("luna", "gpt-6.1-sol", "high");
    char names[3][MODEL_SLUG_MAX];
    CHECK_INT(models_list(names, 3), 1);
    CHECK_STR(names[0], "gpt-6.1-sol");
}

TEST(bad_catalog_preserves_last_good_one) {
    CHECK_INT(load_fixture(), 0);
    const char *bad[] = {"{", "{}", "{\"models\":[]}",
        "{\"models\":[{\"slug\":\"gpt-9-sol\\u0000tail\",\"visibility\":\"list\",\"supported_in_api\":true}]}",
        "{\"models\":[{\"slug\":\"gpt-9-sol\",\"visibility\":\"hide\",\"supported_in_api\":true}]}",
        "{\"models\":[{\"slug\":\"gpt-9-sol\",\"visibility\":\"list\",\"supported_in_api\":false}]}"};
    for (size_t i = 0; i < sizeof bad / sizeof bad[0]; i++) {
        CHECK_INT(load(bad[i]), -1);
        resolves("sol", "gpt-6.1-sol", "high");
        models_view_t v; models_view(&v); CHECK_INT(v.from_backend, 1);
    }
}

TEST(failed_network_fetch_uses_fallback_until_success) {
    CHECK_INT(load("{\"models\":[{\"slug\":\"gpt-7-sol\",\"visibility\":\"list\",\"supported_in_api\":true}]}"), 0);
    resolves("gpt-sol", "gpt-7-sol", "high");
    models_catalog_fetch_failed();
    models_view_t v; models_view(&v);
    CHECK_INT(v.from_backend, 0);
    CHECK(v.loaded_at > 0); /* age still describes the last successful fetch */
    resolves("gpt-sol", "gpt-6.2-sol", "high");
    CHECK_INT(load_fixture(), 0);
    resolves("gpt-sol", "gpt-6.1-sol", "high");
    models_view(&v); CHECK_INT(v.from_backend, 1);
}

TEST(rejected_model_and_reload) {
    CHECK_INT(load_fixture(), 0);
    models_mark_rejected("gpt-6.1-sol");
    models_view_t sol_view; models_view(&sol_view);
    CHECK_INT(sol_view.current[1], 1);
    resolves("gpt-sol", "gpt-6-sol", "high");
    CHECK_INT(load_fixture(), 0);
    resolves("gpt-sol", "gpt-6.1-sol", "high");
    models_mark_rejected("gpt-6-luna");
    models_view_t v; models_view(&v);
    CHECK_INT(v.current[0], 0);
    CHECK_STR(v.family[0], "gpt-6.1-sol");
    resolves("luna", "gpt-6.1-sol", "high");
    char names[4][MODEL_SLUG_MAX];
    CHECK_INT(models_list(names, 4), 2);
    CHECK_STR(names[0], "gpt-6.1-sol");
    CHECK_STR(names[1], "gpt-6-astra");
    CHECK_INT(load_fixture(), 0);
}

TEST(rejected_single_version_and_exhausted_sol) {
    CHECK_INT(load_fixture(), 0);
    models_mark_rejected("gpt-6-astra");
    models_view_t v; models_view(&v);
    CHECK_INT(v.current[2], 0);
    CHECK_STR(v.family[2], "gpt-6.1-sol");
    resolves("astra", "gpt-6.1-sol", "high");
    models_catalog_fetch_failed();
    models_view(&v);
    CHECK_INT(v.from_backend, 0);
    CHECK_INT(v.current[2], 1);
    CHECK_STR(v.family[2], "gpt-6.3-astra");
    resolves("astra", "gpt-6.3-astra", "xhigh");
    models_mark_rejected("gpt-6.3-astra");
    models_view(&v);
    CHECK_INT(v.current[2], 0);
    CHECK_STR(v.family[2], "gpt-6.2-sol");
    resolves("astra", "gpt-6.2-sol", "high");

    CHECK_INT(load_fixture(), 0);
    models_mark_rejected("gpt-6.1-sol");
    resolves("sol", "gpt-6-sol", "high");
    models_mark_rejected("gpt-6-sol");
    models_mark_rejected("gpt-5.6-sol");
    model_sel_t m;
    CHECK_INT(model_resolve("sol", NULL, &m), MODEL_E_UNAVAILABLE);
    CHECK_INT(model_resolve("terra", NULL, &m), MODEL_E_UNAVAILABLE);
    models_mark_rejected("gpt-6-luna");
    models_mark_rejected("gpt-5.6-luna");
    models_mark_rejected("gpt-6-astra");
    models_mark_rejected("gpt-5.6-terra");
    CHECK_INT(model_resolve("luna", NULL, &m), MODEL_E_UNAVAILABLE);
    CHECK_INT(model_resolve("astra", NULL, &m), MODEL_E_UNAVAILABLE);
    models_view(&v);
    CHECK_STR(v.family[1], "");
    CHECK_STR(v.family[2], "");
    CHECK_INT(models_list(NULL, 0), 0);
    CHECK_INT(load_fixture(), 0);
    resolves("sol", "gpt-6.1-sol", "high");
}

TEST(fallback_rejections_survive_failed_refresh) {
    CHECK_INT(load_fixture(), 0);
    models_catalog_fetch_failed();
    models_mark_rejected("gpt-6.2-sol");
    resolves("luna", "gpt-6-luna", "low");
    resolves("astra", "gpt-6.3-astra", "xhigh");
    model_sel_t m;
    CHECK_INT(model_resolve("sol", NULL, &m), MODEL_E_UNAVAILABLE);
    resolves("terra", "gpt-6.1-terra", "medium");
    CHECK_INT(models_list(NULL, 0), 3);
    models_mark_rejected("gpt-6-luna");
    models_mark_rejected("gpt-6.3-astra");
    models_mark_rejected("gpt-6.1-terra");
    models_view_t v; models_view(&v);
    CHECK_INT(v.from_backend, 0);
    CHECK_STR(v.family[0], "");
    CHECK_STR(v.family[1], "");
    CHECK_STR(v.family[2], "");
    CHECK_STR(v.family[3], "");
    CHECK_INT(model_resolve("luna", NULL, &m), MODEL_E_UNAVAILABLE);
    CHECK_INT(model_resolve("sol", NULL, &m), MODEL_E_UNAVAILABLE);
    CHECK_INT(model_resolve("astra", NULL, &m), MODEL_E_UNAVAILABLE);
    CHECK_INT(model_resolve("terra", NULL, &m), MODEL_E_UNAVAILABLE);
    CHECK_INT(models_list(NULL, 0), 0);
    CHECK_INT(load_nov17(), 0);
    models_view(&v);
    CHECK_INT(v.from_backend, 1);
    resolves("astra", "gpt-6.2-astra", "xhigh");
    resolves("sol", "gpt-6.2-sol", "high");
    CHECK_INT(load_fixture(), 0);
}

TEST(terra_only_newest_generation) {
    CHECK_INT(load("{\"models\":[{\"slug\":\"gpt-7-terra\",\"visibility\":\"list\",\"supported_in_api\":true},"
                   "{\"slug\":\"gpt-6-terra\",\"visibility\":\"list\",\"supported_in_api\":true},"
                   "{\"slug\":\"gpt-6.1-sol\",\"visibility\":\"list\",\"supported_in_api\":true},"
                   "{\"slug\":\"gpt-6-luna\",\"visibility\":\"list\",\"supported_in_api\":true},"
                   "{\"slug\":\"gpt-6-astra\",\"visibility\":\"list\",\"supported_in_api\":true}]}"), 0);
    models_view_t v; models_view(&v);
    CHECK_INT(v.from_backend, 1);
    CHECK_INT(v.current[0], 0); CHECK_INT(v.current[1], 0);
    CHECK_INT(v.current[2], 0); CHECK_INT(v.current[3], 1);
    CHECK_STR(v.family[0], "gpt-6.1-sol");
    CHECK_STR(v.family[1], "gpt-6.1-sol");
    CHECK_STR(v.family[2], "gpt-6.1-sol");
    CHECK_STR(v.family[3], "gpt-7-terra");
    char names[4][MODEL_SLUG_MAX];
    CHECK_INT(models_list(names, 4), 1);
    CHECK_STR(names[0], "gpt-7-terra");
    resolves("terra", "gpt-7-terra", "medium");
    resolves("luna", "gpt-6.1-sol", "high");
    resolves("sol", "gpt-6.1-sol", "high");
    resolves("astra", "gpt-6.1-sol", "high");
    models_mark_rejected("gpt-7-terra");
    models_view(&v);
    CHECK_INT(v.current[3], 1);
    resolves("terra", "gpt-6-terra", "medium");
    models_mark_rejected("gpt-6-terra");
    models_view(&v);
    CHECK_INT(v.current[3], 0);
    resolves("terra", "gpt-6.1-sol", "high");
    CHECK_INT(load("{\"models\":[{\"slug\":\"gpt-7-terra\",\"visibility\":\"list\",\"supported_in_api\":true}]}"), 0);
    models_view(&v);
    CHECK_INT(v.from_backend, 1);
    CHECK_INT(v.current[3], 1);
    resolves("terra", "gpt-7-terra", "medium");
    model_sel_t m;
    CHECK_INT(model_resolve("sol", NULL, &m), MODEL_E_UNAVAILABLE);
    CHECK_INT(model_resolve("luna", NULL, &m), MODEL_E_UNAVAILABLE);
    CHECK_INT(model_resolve("astra", NULL, &m), MODEL_E_UNAVAILABLE);
    CHECK_INT(load_fixture(), 0);
}

TEST(four_current_families_are_listed) {
    CHECK_INT(load("{\"models\":[{\"slug\":\"gpt-7-luna\",\"visibility\":\"list\",\"supported_in_api\":true},"
                   "{\"slug\":\"gpt-7-sol\",\"visibility\":\"list\",\"supported_in_api\":true},"
                   "{\"slug\":\"gpt-7-astra\",\"visibility\":\"list\",\"supported_in_api\":true},"
                   "{\"slug\":\"gpt-7-terra\",\"visibility\":\"list\",\"supported_in_api\":true}]}"), 0);
    char names[4][MODEL_SLUG_MAX];
    CHECK_INT(models_list(names, 4), 4);
    CHECK_STR(names[0], "gpt-7-luna");
    CHECK_STR(names[1], "gpt-7-sol");
    CHECK_STR(names[2], "gpt-7-astra");
    CHECK_STR(names[3], "gpt-7-terra");
    resolves("terra", "gpt-7-terra", "medium");
    CHECK_INT(load_fixture(), 0);
}

TEST(terra_6_1_is_current_and_5_6_is_retired) {
    CHECK_INT(load_today(), 0);
    models_view_t v; models_view(&v);
    CHECK_INT(v.from_backend, 1);
    CHECK_STR(v.family[0], "gpt-6-luna");
    CHECK_STR(v.family[1], "gpt-6.1-sol");
    CHECK_STR(v.family[2], "gpt-6-astra");
    CHECK_STR(v.family[3], "gpt-6.1-terra");
    CHECK_INT(v.current[0], 1); CHECK_INT(v.current[1], 1);
    CHECK_INT(v.current[2], 1); CHECK_INT(v.current[3], 1);
    char names[4][MODEL_SLUG_MAX];
    CHECK_INT(models_list(names, 4), 4);
    CHECK_STR(names[0], "gpt-6-luna");
    CHECK_STR(names[1], "gpt-6.1-sol");
    CHECK_STR(names[2], "gpt-6-astra");
    CHECK_STR(names[3], "gpt-6.1-terra");
    resolves("terra", "gpt-6.1-terra", "medium");
    resolves("gpt-terra", "gpt-6.1-terra", "medium");
    resolves("gpt-5.6-terra", "gpt-6.1-terra", "medium");
    resolves("gpt-5.6-terra@high", "gpt-6.1-terra", "high");
    model_sel_t m;
    CHECK_INT(model_resolve("gpt-terra@ultra[1m]", NULL, &m), MODEL_OK);
    CHECK_STR(m.slug, "gpt-6.1-terra");
    CHECK_STR(m.effort, "ultra");
    CHECK_STR(m.wire_effort, "max");
    /* With 6.1 Terra rejected, the listed gpt-5.6-terra is still never chosen. */
    models_mark_rejected("gpt-6.1-terra");
    models_view(&v);
    CHECK_INT(v.current[3], 0);
    CHECK_STR(v.family[3], "gpt-6.1-sol");
    resolves("terra", "gpt-6.1-sol", "high");
    resolves("gpt-5.6-terra", "gpt-6.1-sol", "high");
    CHECK_INT(models_list(NULL, 0), 3);
    CHECK_INT(load_fixture(), 0);
}

TEST(fallback_terra_rejected_uses_sol) {
    CHECK_INT(load_today(), 0);
    models_catalog_fetch_failed();
    resolves("terra", "gpt-6.1-terra", "medium");
    models_mark_rejected("gpt-6.1-terra");
    models_view_t v; models_view(&v);
    CHECK_INT(v.from_backend, 0);
    CHECK_INT(v.current[3], 0);
    CHECK_STR(v.family[3], "gpt-6.2-sol");
    resolves("terra", "gpt-6.2-sol", "high");
    resolves("gpt-5.6-terra", "gpt-6.2-sol", "high");
    CHECK_INT(load_fixture(), 0);
}

TEST(retired_terra_is_never_a_candidate) {
    /* Generation-5-only catalog: without the retired list, 5.6 terra would be current. */
    CHECK_INT(load("{\"models\":[{\"slug\":\"gpt-5.6-terra\",\"visibility\":\"list\",\"supported_in_api\":true},"
                   "{\"slug\":\"gpt-5.6-sol\",\"visibility\":\"list\",\"supported_in_api\":true}]}"), 0);
    models_view_t v; models_view(&v);
    CHECK_INT(v.current[3], 0);
    CHECK_STR(v.family[3], "gpt-5.6-sol");
    resolves("terra", "gpt-5.6-sol", "high");
    resolves("gpt-5.6-terra", "gpt-5.6-sol", "high");
    char names[4][MODEL_SLUG_MAX];
    CHECK_INT(models_list(names, 4), 1);
    CHECK_STR(names[0], "gpt-5.6-sol");
    /* Rejecting the last generation-6 model must not promote 5.6 terra. */
    CHECK_INT(load("{\"models\":[{\"slug\":\"gpt-6.1-sol\",\"visibility\":\"list\",\"supported_in_api\":true},"
                   "{\"slug\":\"gpt-5.6-terra\",\"visibility\":\"list\",\"supported_in_api\":true}]}"), 0);
    resolves("terra", "gpt-6.1-sol", "high");
    models_mark_rejected("gpt-6.1-sol");
    model_sel_t m;
    CHECK_INT(model_resolve("terra", NULL, &m), MODEL_E_UNAVAILABLE);
    CHECK_INT(model_resolve("gpt-5.6-terra", NULL, &m), MODEL_E_UNAVAILABLE);
    CHECK_INT(models_list(NULL, 0), 0);
    /* A catalog holding only the retired model is not installed. */
    CHECK_INT(load("{\"models\":[{\"slug\":\"gpt-5.6-terra\",\"visibility\":\"list\",\"supported_in_api\":true}]}"), -1);
    CHECK_INT(load_fixture(), 0);
}

TEST(effort_and_errors) {
    model_sel_t m;
    CHECK_INT(model_resolve("gpt-sol", "low", &m), MODEL_OK);
    CHECK_STR(m.effort, "low");
    CHECK_INT(model_resolve("gpt-6-sol@max", "low", &m), MODEL_OK);
    CHECK_STR(m.effort, "max");
    CHECK_STR(m.wire_effort, "max");
    CHECK_INT(model_resolve("gpt-luna@ultra", NULL, &m), MODEL_OK);
    CHECK_STR(m.effort, "max");
    CHECK_STR(m.wire_effort, "max");
    CHECK_INT(model_resolve("gpt-terra@ultra[1m]", NULL, &m), MODEL_OK);
    CHECK_STR(m.effort, "ultra");
    CHECK_STR(m.wire_effort, "max");
    CHECK_INT(model_resolve("gpt-sol@Persistent", NULL, &m), MODEL_E_BAD_EFFORT);
    CHECK_INT(model_resolve("gpt-sol@persistentx", NULL, &m), MODEL_E_BAD_EFFORT);
    CHECK_INT(model_resolve("gpt-sol@turbo", NULL, &m), MODEL_E_BAD_EFFORT);
    CHECK_INT(model_resolve("gpt-sol@", NULL, &m), MODEL_E_BAD_EFFORT);
    CHECK_INT(model_resolve("gpt-6-solar", NULL, &m), MODEL_E_UNKNOWN);
    CHECK_INT(model_resolve("gpt-5.5", NULL, &m), MODEL_E_UNKNOWN);
    CHECK_INT(model_resolve("gpt-6.1.2-sol", NULL, &m), MODEL_E_UNKNOWN);
    CHECK_INT(model_resolve("GPT-6-ASTRA", NULL, &m), MODEL_E_UNKNOWN);
    CHECK_INT(model_resolve("claude-haiku-4-5", "high", &m), MODEL_OK);
    CHECK_STR(m.slug, "gpt-6-luna"); CHECK_STR(m.effort, "low"); CHECK_INT(m.remapped, 1);
}

TEST(catalog_2026_11_17) {
    CHECK_INT(load_nov17(), 0);
    models_view_t v; models_view(&v);
    CHECK_INT(v.from_backend, 1);
    CHECK_STR(v.family[0], "gpt-6-luna");
    CHECK_STR(v.family[1], "gpt-6.2-sol");
    CHECK_STR(v.family[2], "gpt-6.2-astra");
    CHECK_STR(v.family[3], "gpt-6.1-terra");
    CHECK_INT(v.current[0], 1); CHECK_INT(v.current[1], 1);
    CHECK_INT(v.current[2], 1); CHECK_INT(v.current[3], 1);
    char names[4][MODEL_SLUG_MAX];
    CHECK_INT(models_list(names, 4), 4);
    CHECK_STR(names[0], "gpt-6-luna");
    CHECK_STR(names[1], "gpt-6.2-sol");
    CHECK_STR(names[2], "gpt-6.2-astra");
    CHECK_STR(names[3], "gpt-6.1-terra");
    resolves("sol", "gpt-6.2-sol", "high");
    resolves("gpt-sol", "gpt-6.2-sol", "high");
    resolves("gpt-6.1-sol", "gpt-6.2-sol", "high");
    resolves("gpt-6-sol", "gpt-6.2-sol", "high");
    resolves("astra", "gpt-6.2-astra", "xhigh");
    resolves("gpt-astra", "gpt-6.2-astra", "xhigh");
    resolves("gpt-6-astra", "gpt-6.2-astra", "xhigh");
    resolves("gpt-6.2-astra", "gpt-6.2-astra", "xhigh");
    resolves("gpt-5.6-terra", "gpt-6.1-terra", "medium");
    models_mark_rejected("gpt-6.2-astra");
    models_view(&v);
    CHECK_INT(v.current[2], 1);
    resolves("astra", "gpt-6-astra", "xhigh");
    models_mark_rejected("gpt-6.2-sol");
    resolves("sol", "gpt-6.1-sol", "high");
}

TEST(catalog_2026_12_11_and_persistent) {
    CHECK_INT(load_dec11(), 0);
    models_view_t v; models_view(&v);
    CHECK_INT(v.from_backend, 1);
    CHECK_STR(v.family[0], "gpt-6-luna");
    CHECK_STR(v.family[1], "gpt-6.2-sol");
    CHECK_STR(v.family[2], "gpt-6.3-astra");
    CHECK_STR(v.family[3], "gpt-6.1-terra");
    CHECK_INT(v.current[0], 1); CHECK_INT(v.current[1], 1);
    CHECK_INT(v.current[2], 1); CHECK_INT(v.current[3], 1);
    CHECK_INT(v.persistent[0], 0); CHECK_INT(v.persistent[1], 0);
    CHECK_INT(v.persistent[2], 1); CHECK_INT(v.persistent[3], 0);
    char names[4][MODEL_SLUG_MAX];
    CHECK_INT(models_list(names, 4), 4);
    CHECK_STR(names[0], "gpt-6-luna");
    CHECK_STR(names[1], "gpt-6.2-sol");
    CHECK_STR(names[2], "gpt-6.3-astra");
    CHECK_STR(names[3], "gpt-6.1-terra");
    resolves("astra", "gpt-6.3-astra", "xhigh");
    resolves("gpt-6.2-astra", "gpt-6.3-astra", "xhigh");
    sends("gpt-astra@persistent", "gpt-6.3-astra", "persistent", "disabled");
    sends("gpt-6.3-astra@persistent[1m]", "gpt-6.3-astra", "persistent", "disabled");
    sends("gpt-astra@ultra", "gpt-6.3-astra", "ultra", "max");
    sends("gpt-astra@max", "gpt-6.3-astra", "max", "max");
    sends("gpt-sol@persistent", "gpt-6.2-sol", "persistent", "max");
    sends("gpt-terra@persistent", "gpt-6.1-terra", "persistent", "max");
    sends("gpt-luna@persistent", "gpt-6-luna", "persistent", "max");
    sends("gpt-luna@ultra", "gpt-6-luna", "max", "max");
    /* Persistent follows the resolved slug: 6.2 Astra does not offer it. */
    models_mark_rejected("gpt-6.3-astra");
    models_view(&v);
    CHECK_INT(v.current[2], 1);
    CHECK_STR(v.family[2], "gpt-6.2-astra");
    CHECK_INT(v.persistent[2], 0);
    sends("gpt-astra@persistent", "gpt-6.2-astra", "persistent", "max");
    CHECK_INT(load_fixture(), 0);
}

TEST(body_effort_persistent_uses_the_same_mapping) {
    CHECK_INT(load_dec11(), 0);
    model_sel_t m;
    CHECK_INT(model_resolve("gpt-astra", "persistent", &m), MODEL_OK);
    CHECK_STR(m.effort, "persistent"); CHECK_STR(m.wire_effort, "disabled");
    CHECK_INT(model_resolve("gpt-sol", "ultra", &m), MODEL_OK);
    CHECK_STR(m.effort, "ultra"); CHECK_STR(m.wire_effort, "max");
    CHECK_INT(model_resolve("gpt-astra@low", "persistent", &m), MODEL_OK);
    CHECK_STR(m.effort, "low"); CHECK_STR(m.wire_effort, "low");
    CHECK_INT(load_fixture(), 0);
}

TEST(fallback_persistent_is_6_3_astra_only) {
    CHECK_INT(load_fixture(), 0);
    models_catalog_fetch_failed();
    models_view_t v; models_view(&v);
    CHECK_INT(v.from_backend, 0);
    CHECK_INT(v.persistent[0], 0); CHECK_INT(v.persistent[1], 0);
    CHECK_INT(v.persistent[2], 1); CHECK_INT(v.persistent[3], 0);
    sends("gpt-astra@persistent", "gpt-6.3-astra", "persistent", "disabled");
    sends("gpt-sol@persistent", "gpt-6.2-sol", "persistent", "max");
    models_mark_rejected("gpt-6.3-astra");
    models_view(&v);
    CHECK_INT(v.current[2], 0);
    CHECK_STR(v.family[2], "gpt-6.2-sol");
    CHECK_INT(v.persistent[2], 0);
    sends("gpt-astra@persistent", "gpt-6.2-sol", "persistent", "max");
    CHECK_INT(load_fixture(), 0);
}

TEST(persistent_needs_a_well_formed_catalog_entry) {
    /* The older fixtures carry no supported_reasoning_levels. */
    CHECK_INT(load_nov17(), 0);
    models_view_t v; models_view(&v);
    CHECK_INT(v.persistent[2], 0);
    sends("gpt-astra@persistent", "gpt-6.2-astra", "persistent", "max");
    const char *shapes[] = {
        "\"supported_reasoning_levels\":\"persistent\"",
        "\"supported_reasoning_levels\":{\"effort\":\"persistent\"}",
        "\"supported_reasoning_levels\":[\"persistent\"]",
        "\"supported_reasoning_levels\":[{\"effort\":1}]",
        "\"supported_reasoning_levels\":[{}]",
        "\"supported_reasoning_levels\":[{\"effort\":\"persistent\\u0000x\"}]",
        "\"supported_reasoning_levels\":[{\"effort\":\"Persistent\"}]",
        "\"supported_reasoning_levels\":null",
    };
    char json[512];
    for (size_t i = 0; i < sizeof shapes / sizeof shapes[0]; i++) {
        snprintf(json, sizeof json,
                 "{\"models\":[{\"slug\":\"gpt-6.3-astra\",\"visibility\":\"list\",\"supported_in_api\":true,%s},"
                 "{\"slug\":\"gpt-6.2-sol\",\"visibility\":\"list\",\"supported_in_api\":true}]}", shapes[i]);
        CHECK_INT(load(json), 0);
        models_view(&v);
        CHECK_STR(v.family[2], "gpt-6.3-astra");
        CHECK_INT(v.persistent[2], 0);
        sends("gpt-astra@persistent", "gpt-6.3-astra", "persistent", "max");
    }
    /* A valid element counts whether it comes before or after a malformed one. */
    CHECK_INT(load("{\"models\":[{\"slug\":\"gpt-6.3-astra\",\"visibility\":\"list\",\"supported_in_api\":true,"
                   "\"supported_reasoning_levels\":[\"x\",{\"effort\":\"persistent\"}]}]}"), 0);
    models_view(&v);
    CHECK_INT(v.persistent[2], 1);
    CHECK_INT(load("{\"models\":[{\"slug\":\"gpt-6.3-astra\",\"visibility\":\"list\",\"supported_in_api\":true,"
                   "\"supported_reasoning_levels\":[{\"effort\":\"persistent\"},null,{\"effort\":2}]}]}"), 0);
    models_view(&v);
    CHECK_INT(v.persistent[2], 1);
    CHECK_INT(load_fixture(), 0);
}

/* The flag comes from the catalog row the family resolves to, never from the slug's name. */
TEST(persistent_is_catalog_driven) {
    const char *sol_offers =
        "{\"models\":[{\"slug\":\"gpt-6.2-sol\",\"visibility\":\"list\",\"supported_in_api\":true,"
        "\"supported_reasoning_levels\":[{\"effort\":\"max\"},{\"effort\":\"persistent\"}]},"
        "{\"slug\":\"gpt-6.3-astra\",\"visibility\":\"list\",\"supported_in_api\":true,"
        "\"supported_reasoning_levels\":[{\"effort\":\"max\"}]},"
        "{\"slug\":\"gpt-5.6-luna\",\"visibility\":\"list\",\"supported_in_api\":true}]}";
    CHECK_INT(load(sol_offers), 0);
    models_view_t v; models_view(&v);
    /* luna is only served in generation 5, so it is not current and resolves to sol. */
    CHECK_INT(v.current[0], 0);
    CHECK_STR(v.family[0], "gpt-6.2-sol");
    CHECK_INT(v.persistent[0], 1); CHECK_INT(v.persistent[1], 1);
    CHECK_INT(v.persistent[2], 0); CHECK_INT(v.persistent[3], 1);
    sends("gpt-sol@persistent", "gpt-6.2-sol", "persistent", "disabled");
    sends("gpt-luna@persistent", "gpt-6.2-sol", "persistent", "disabled");
    sends("gpt-terra@persistent", "gpt-6.2-sol", "persistent", "disabled");
    sends("gpt-astra@persistent", "gpt-6.3-astra", "persistent", "max");
    /* Same slug, changed levels: a reload replaces the flag. */
    CHECK_INT(load("{\"models\":[{\"slug\":\"gpt-6.2-sol\",\"visibility\":\"list\",\"supported_in_api\":true,"
                   "\"supported_reasoning_levels\":[{\"effort\":\"max\"}]},"
                   "{\"slug\":\"gpt-6.3-astra\",\"visibility\":\"list\",\"supported_in_api\":true,"
                   "\"supported_reasoning_levels\":[{\"effort\":\"persistent\"}]}]}"), 0);
    sends("gpt-sol@persistent", "gpt-6.2-sol", "persistent", "max");
    sends("gpt-astra@persistent", "gpt-6.3-astra", "persistent", "disabled");
    /* A failed refresh over a retained catalog uses the fallback table, whose 6.3 Astra offers it. */
    CHECK_INT(load(sol_offers), 0);
    sends("gpt-astra@persistent", "gpt-6.3-astra", "persistent", "max");
    models_catalog_fetch_failed();
    sends("gpt-astra@persistent", "gpt-6.3-astra", "persistent", "disabled");
    sends("gpt-sol@persistent", "gpt-6.2-sol", "persistent", "max");
    /* A rejection survives the failed refresh; a successful reload clears it. */
    models_mark_rejected("gpt-6.3-astra");
    models_catalog_fetch_failed();
    models_view(&v);
    CHECK_STR(v.family[2], "gpt-6.2-sol");
    CHECK_INT(v.persistent[2], 0);
    CHECK_INT(load(sol_offers), 0);
    models_view(&v);
    CHECK_STR(v.family[2], "gpt-6.3-astra");
    CHECK_INT(v.persistent[2], 0);
    CHECK_INT(load_fixture(), 0);
}

TEST(suffix_beats_a_conflicting_body_effort) {
    CHECK_INT(load_dec11(), 0);
    model_sel_t m;
    CHECK_INT(model_resolve("gpt-astra@persistent", "low", &m), MODEL_OK);
    CHECK_STR(m.effort, "persistent"); CHECK_STR(m.wire_effort, "disabled");
    CHECK_INT(model_resolve("claude-haiku-4-5", "persistent", &m), MODEL_OK);
    CHECK_STR(m.slug, "gpt-6-luna"); CHECK_STR(m.effort, "low"); CHECK_STR(m.wire_effort, "low");
    CHECK_INT(load_fixture(), 0);
}

int main(void) {
    RUN(fallback_and_aliases);
    RUN(today_catalog_and_list);
    RUN(new_generation_and_version_order);
    RUN(deprecated_family_uses_a_listed_sol_when_available);
    RUN(hidden_rows_do_not_change_generation_or_rank);
    RUN(bad_catalog_preserves_last_good_one);
    RUN(failed_network_fetch_uses_fallback_until_success);
    RUN(rejected_model_and_reload);
    RUN(rejected_single_version_and_exhausted_sol);
    RUN(fallback_rejections_survive_failed_refresh);
    RUN(terra_only_newest_generation);
    RUN(four_current_families_are_listed);
    RUN(terra_6_1_is_current_and_5_6_is_retired);
    RUN(fallback_terra_rejected_uses_sol);
    RUN(retired_terra_is_never_a_candidate);
    RUN(effort_and_errors);
    RUN(catalog_2026_11_17);
    RUN(catalog_2026_12_11_and_persistent);
    RUN(body_effort_persistent_uses_the_same_mapping);
    RUN(fallback_persistent_is_6_3_astra_only);
    RUN(persistent_needs_a_well_formed_catalog_entry);
    RUN(persistent_is_catalog_driven);
    RUN(suffix_beats_a_conflicting_body_effort);
    TEST_MAIN_END();
}
