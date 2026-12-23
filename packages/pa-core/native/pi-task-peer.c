// Linux only. Hand the verified, connected stream to Node without reopening it.
// The listener is bound here so libuv never owns or unlinks its pathname.
#define _GNU_SOURCE
#include <node_api.h>
#include <errno.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>
#include <fcntl.h>
#include <sys/file.h>

static napi_value open_socket(napi_env env, napi_callback_info info) {
    napi_value args[2], result;
    size_t argc = 2, size;
    int32_t pid;
    struct sockaddr_un path = { .sun_family = AF_UNIX };
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 2 ||
        napi_get_value_int32(env, args[1], &pid) != napi_ok || pid < 0 ||
        napi_get_value_string_utf8(env, args[0], NULL, 0, &size) != napi_ok ||
        size == 0 || size >= sizeof(path.sun_path) ||
        napi_get_value_string_utf8(env, args[0], path.sun_path, sizeof(path.sun_path), NULL) != napi_ok ||
        path.sun_path[0] != '/' || strlen(path.sun_path) != size) return NULL;

    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (fd < 0) return NULL;
    if (pid == 0) {
        if (fchmod(fd, 0600) || bind(fd, (struct sockaddr *)&path, sizeof(path)) || listen(fd, 4)) goto reject;
    } else {
        struct ucred peer;
        socklen_t length = sizeof(peer);
        if (connect(fd, (struct sockaddr *)&path, sizeof(path)) ||
            getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &length) ||
            length != sizeof(peer) || peer.pid != pid || peer.uid != getuid()) goto reject;
    }
    if (napi_create_int32(env, fd, &result) == napi_ok) return result;
reject:
    close(fd);
    return NULL;
}

// Inspect a borrowed connected stream. The caller retains ownership even on error.
static napi_value credentials(napi_env env, napi_callback_info info) {
    napi_value args[2], result, pid, uid;
    size_t argc = 2;
    double number;
    int type;
    struct sockaddr_un address;
    struct ucred peer;
    socklen_t size = sizeof(address), typesize = sizeof(type), length = sizeof(peer);
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 1 ||
        napi_get_value_double(env, args[0], &number) != napi_ok ||
        !(number >= 0 && number <= INT32_MAX) || (int)number != number) return NULL;
    int fd = (int)number;
    if (getpeername(fd, (struct sockaddr *)&address, &size) || address.sun_family != AF_UNIX ||
        getsockopt(fd, SOL_SOCKET, SO_TYPE, &type, &typesize) || typesize != sizeof(type) || type != SOCK_STREAM ||
        getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &length) ||
        length != sizeof(peer) || peer.pid <= 0 || peer.uid != getuid()) return NULL;
    if (napi_create_object(env, &result) != napi_ok ||
        napi_create_int32(env, peer.pid, &pid) != napi_ok ||
        napi_create_uint32(env, peer.uid, &uid) != napi_ok ||
        napi_set_named_property(env, result, "pid", pid) != napi_ok ||
        napi_set_named_property(env, result, "uid", uid) != napi_ok) return NULL;
    return result;
}

// Borrow the private launch directory descriptor. Closing it releases the
// lock even on process death. Never create or remove a lock pathname.
static napi_value lock_tasks(napi_env env, napi_callback_info info) {
    napi_value args[2], result;
    size_t argc = 2;
    bool read_only = false;
    int32_t fd;
    struct stat st;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 1 ||
        (argc == 2 && napi_get_value_bool(env, args[1], &read_only) != napi_ok) ||
        napi_get_value_int32(env, args[0], &fd) != napi_ok || fd < 0 ||
        fcntl(fd, F_GETFD) != FD_CLOEXEC || fstat(fd, &st) || !S_ISDIR(st.st_mode) ||
        st.st_uid != getuid() || (st.st_mode & 077)) return NULL;
    int acquired = flock(fd, (read_only ? LOCK_SH : LOCK_EX) | LOCK_NB) == 0;
    if (!acquired && errno != EWOULDBLOCK) return NULL;
    if (napi_get_boolean(env, acquired, &result) != napi_ok) return NULL;
    return result;
}

NAPI_MODULE_INIT() {
    napi_value lock;
    if (napi_create_function(env, "lockTasks", NAPI_AUTO_LENGTH, lock_tasks, NULL, &lock) != napi_ok) return NULL;
    napi_value fn, inspect;
    if (napi_create_function(env, "openTaskSocket", NAPI_AUTO_LENGTH, open_socket, NULL, &fn) != napi_ok) return NULL;
    if (napi_create_function(env, "credentials", NAPI_AUTO_LENGTH, credentials, NULL, &inspect) != napi_ok ||
        napi_set_named_property(env, fn, "credentials", inspect) != napi_ok) return NULL;
    if (napi_set_named_property(env, fn, "lockTasks", lock) != napi_ok) return NULL;
    return fn;
}
