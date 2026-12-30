#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/fs.h>
#include <node_api.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>

static napi_value fail(napi_env env, int number) {
  napi_value error, message, code;
  napi_create_string_utf8(env, "Daily Facts filesystem operation failed", NAPI_AUTO_LENGTH, &message);
  napi_create_error(env, NULL, message, &error);
  napi_create_int32(env, number, &code);
  napi_set_named_property(env, error, "errno", code);
  napi_throw(env, error);
  return NULL;
}

static napi_value result(napi_env env, int value) {
  if (value < 0) return fail(env, errno);
  napi_value number;
  napi_create_int32(env, value, &number);
  return number;
}

static bool args(napi_env env, napi_callback_info info, napi_value *values, size_t need) {
  size_t count = need;
  return napi_get_cb_info(env, info, &count, values, NULL, NULL) == napi_ok && count == need;
}

static bool fd_arg(napi_env env, napi_value value, int *fd) {
  int32_t number;
  double exact;
  if (napi_get_value_int32(env, value, &number) != napi_ok ||
      napi_get_value_double(env, value, &exact) != napi_ok ||
      number < 0 || number != exact) return false;
  *fd = number;
  return true;
}

static bool name_arg(napi_env env, napi_value value, char name[256]) {
  size_t length, copied;
  if (napi_get_value_string_utf8(env, value, NULL, 0, &length) != napi_ok ||
      length == 0 || length >= 256 ||
      napi_get_value_string_utf8(env, value, name, 256, &copied) != napi_ok ||
      copied != length || strlen(name) != length) return false;
  return !strchr(name, '/') && strcmp(name, ".") && strcmp(name, "..");
}

static bool child_args(napi_env env, napi_value *values, int *fd, char name[256]) {
  return fd_arg(env, values[0], fd) && name_arg(env, values[1], name);
}

static napi_value open_child(napi_env env, napi_callback_info info) {
  napi_value values[3];
  int fd;
  char name[256];
  int32_t kind;
  double exact;
  if (!args(env, info, values, 3) || !child_args(env, values, &fd, name) ||
      napi_get_value_int32(env, values[2], &kind) != napi_ok ||
      napi_get_value_double(env, values[2], &exact) != napi_ok ||
      kind != exact || kind < 0 || kind > 2) return fail(env, EINVAL);
  const int modes[] = {
    O_RDONLY | O_DIRECTORY,
    O_RDONLY | O_NONBLOCK,
    O_WRONLY | O_CREAT | O_EXCL,
  };
  return result(env, openat(fd, name, O_CLOEXEC | O_NOFOLLOW | modes[kind], 0600));
}

static napi_value mkdir_child(napi_env env, napi_callback_info info) {
  napi_value values[2];
  int fd;
  char name[256];
  if (!args(env, info, values, 2) || !child_args(env, values, &fd, name)) return fail(env, EINVAL);
  return result(env, mkdirat(fd, name, 0700));
}

static napi_value unlink_child(napi_env env, napi_callback_info info) {
  napi_value values[2];
  int fd;
  char name[256];
  if (!args(env, info, values, 2) || !child_args(env, values, &fd, name)) return fail(env, EINVAL);
  return result(env, unlinkat(fd, name, 0));
}

static napi_value publish_child(napi_env env, napi_callback_info info) {
  napi_value values[4];
  int fd;
  char staging[256], target[256];
  bool replace;
  if (!args(env, info, values, 4) || !child_args(env, values, &fd, staging) ||
      !name_arg(env, values[2], target) || strcmp(staging, target) == 0 ||
      napi_get_value_bool(env, values[3], &replace) != napi_ok) return fail(env, EINVAL);
  return result(env, replace ? renameat(fd, staging, fd, target) :
    renameat2(fd, staging, fd, target, RENAME_NOREPLACE));
}

static napi_value close_child(napi_env env, napi_callback_info info) {
  napi_value values[1];
  int fd;
  if (!args(env, info, values, 1) || !fd_arg(env, values[0], &fd)) return fail(env, EINVAL);
  return result(env, close(fd));
}

static napi_value lock_directory(napi_env env, napi_callback_info info) {
  napi_value values[2];
  int fd;
  bool exclusive;
  struct stat stat;
  if (!args(env, info, values, 2) || !fd_arg(env, values[0], &fd) ||
      napi_get_value_bool(env, values[1], &exclusive) != napi_ok) return fail(env, EINVAL);
  if (fstat(fd, &stat) < 0) return fail(env, errno);
  if (!S_ISDIR(stat.st_mode)) return fail(env, ENOTDIR);
  return result(env, flock(fd, (exclusive ? LOCK_EX : LOCK_SH) | LOCK_NB));
}

static napi_value lock_ticket_reader(napi_env env, napi_callback_info info) {
  napi_value values[1];
  int fd;
  struct stat stat;
  if (!args(env, info, values, 1) || !fd_arg(env, values[0], &fd)) return fail(env, EINVAL);
  if (fstat(fd, &stat) < 0) return fail(env, errno);
  if (!S_ISREG(stat.st_mode) || stat.st_uid != getuid() || stat.st_nlink != 1 ||
      (stat.st_mode & 07777) != 0600) return fail(env, EPERM);
  return result(env, flock(fd, LOCK_SH | LOCK_NB));
}

NAPI_MODULE_INIT() {
  const napi_property_descriptor functions[] = {
    { .utf8name = "openChild", .method = open_child },
    { .utf8name = "closeChild", .method = close_child },
    { .utf8name = "mkdirChild", .method = mkdir_child },
    { .utf8name = "unlinkChild", .method = unlink_child },
    { .utf8name = "publishChild", .method = publish_child },
    { .utf8name = "lockDirectory", .method = lock_directory },
    { .utf8name = "lockTicketReader", .method = lock_ticket_reader },
  };
  if (napi_define_properties(env, exports, sizeof(functions) / sizeof(*functions), functions) != napi_ok)
    return fail(env, EIO);
  return exports;
}
