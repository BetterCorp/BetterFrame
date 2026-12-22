#include <gio/gio.h>

static GResolverClass *parent_resolver;
static GResolver *content_resolver;
static GHashTable *routes;
static GMutex routes_lock;
static gsize resolver_installed;

static gchar *destination_for(const gchar *hostname)
{
    gchar *key = g_ascii_strdown(hostname, -1);
    gsize length = strlen(key);
    if (length && key[length - 1] == '.') key[length - 1] = '\0';
    g_mutex_lock(&routes_lock);
    gchar *destination = routes ? g_strdup(g_hash_table_lookup(routes, key)) : NULL;
    g_mutex_unlock(&routes_lock);
    g_free(key);
    return destination;
}

static GList *lookup_name(GResolver *resolver, const gchar *hostname,
                          GCancellable *cancellable, GError **error)
{
    gchar *destination = destination_for(hostname);
    GList *result = parent_resolver->lookup_by_name(resolver, destination ? destination : hostname,
                                                    cancellable, error);
    g_free(destination);
    return result;
}

static void lookup_name_async(GResolver *resolver, const gchar *hostname,
                              GCancellable *cancellable, GAsyncReadyCallback callback, gpointer data)
{
    gchar *destination = destination_for(hostname);
    parent_resolver->lookup_by_name_async(resolver, destination ? destination : hostname,
                                          cancellable, callback, data);
    g_free(destination);
}

static GList *lookup_name_with_flags(GResolver *resolver, const gchar *hostname,
                                     GResolverNameLookupFlags flags, GCancellable *cancellable,
                                     GError **error)
{
    gchar *destination = destination_for(hostname);
    GList *result = parent_resolver->lookup_by_name_with_flags(resolver,
        destination ? destination : hostname, flags, cancellable, error);
    g_free(destination);
    return result;
}

static void lookup_name_with_flags_async(GResolver *resolver, const gchar *hostname,
                                         GResolverNameLookupFlags flags, GCancellable *cancellable,
                                         GAsyncReadyCallback callback, gpointer data)
{
    gchar *destination = destination_for(hostname);
    parent_resolver->lookup_by_name_with_flags_async(resolver, destination ? destination : hostname,
        flags, cancellable, callback, data);
    g_free(destination);
}

static void configure_resolver(gpointer klass, gpointer unused)
{
    GResolverClass *resolver = G_RESOLVER_CLASS(klass);
    (void)unused;
    parent_resolver = g_type_class_peek_parent(klass);
    resolver->lookup_by_name = lookup_name;
    resolver->lookup_by_name_async = lookup_name_async;
    if (parent_resolver->lookup_by_name_with_flags)
        resolver->lookup_by_name_with_flags = lookup_name_with_flags;
    if (parent_resolver->lookup_by_name_with_flags_async)
        resolver->lookup_by_name_with_flags_async = lookup_name_with_flags_async;
}

static gboolean install_resolver(void)
{
    GResolver *standard = g_resolver_get_default();
    GType parent = G_OBJECT_TYPE(standard);
    GTypeQuery sizes = {0};
    g_type_query(parent, &sizes);
    if (!sizes.class_size || !sizes.instance_size || g_type_test_flags(parent, G_TYPE_FLAG_FINAL)) {
        g_object_unref(standard);
        return FALSE;
    }

    // Subclass the installed resolver using its public class layout. All
    // reverse, SRV and record lookups still use the platform implementation.
    GType type = g_type_register_static_simple(parent, "BetterFrameContentResolver",
        sizes.class_size, configure_resolver, sizes.instance_size, NULL, 0);
    if (!type) {
        g_object_unref(standard);
        return FALSE;
    }

    content_resolver = g_object_new(type, NULL);
    GParamSpec *timeout = g_object_class_find_property(G_OBJECT_GET_CLASS(standard), "timeout");
    if (timeout) {
        GValue value = G_VALUE_INIT;
        g_value_init(&value, G_PARAM_SPEC_VALUE_TYPE(timeout));
        g_object_get_property(G_OBJECT(standard), "timeout", &value);
        g_object_set_property(G_OBJECT(content_resolver), "timeout", &value);
        g_value_unset(&value);
    }
    g_resolver_set_default(content_resolver);
    g_object_unref(standard);
    return TRUE;
}

int betterframe_hostnames_replace(const char *const *names, const char *const *destinations, size_t count)
{
    if (g_once_init_enter(&resolver_installed)) {
        gboolean installed = install_resolver();
        g_once_init_leave(&resolver_installed, installed ? 1 : 2);
    }
    if (resolver_installed != 1) return 0;

    GHashTable *replacement = g_hash_table_new_full(g_str_hash, g_str_equal, g_free, g_free);
    for (size_t i = 0; i < count; ++i)
        g_hash_table_insert(replacement, g_strdup(names[i]), g_strdup(destinations[i]));
    g_mutex_lock(&routes_lock);
    GHashTable *previous = routes;
    routes = replacement;
    g_mutex_unlock(&routes_lock);
    if (previous) g_hash_table_unref(previous);
    g_signal_emit_by_name(content_resolver, "reload");
    return 1;
}
