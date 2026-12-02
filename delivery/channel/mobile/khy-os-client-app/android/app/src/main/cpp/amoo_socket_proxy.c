#define _GNU_SOURCE
#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

/* Byte-for-byte proxy: stdin/stdout <-> abstract @agentbus. No protocol parsing. */
int main(void) {
    signal(SIGPIPE, SIG_IGN);
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return 10;

    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    const char *name = "agentbus";
    addr.sun_path[0] = '\0';
    memcpy(addr.sun_path + 1, name, strlen(name));
    socklen_t len = (socklen_t)(offsetof(struct sockaddr_un, sun_path) + 1 + strlen(name));
    if (connect(fd, (struct sockaddr *)&addr, len) != 0) {
        fprintf(stderr, "agentbus connect failed: %s\n", strerror(errno));
        close(fd);
        return 11;
    }

    unsigned char buf[16384];
    int stdin_open = 1;
    while (1) {
        struct pollfd fds[2];
        fds[0].fd = fd;
        fds[0].events = POLLIN;
        fds[0].revents = 0;
        fds[1].fd = stdin_open ? STDIN_FILENO : -1;
        fds[1].events = POLLIN;
        fds[1].revents = 0;
        int rc = poll(fds, 2, -1);
        if (rc < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (fds[0].revents & (POLLIN | POLLHUP | POLLERR)) {
            ssize_t n = read(fd, buf, sizeof(buf));
            if (n > 0) {
                ssize_t off = 0;
                while (off < n) {
                    ssize_t w = write(STDOUT_FILENO, buf + off, (size_t)(n - off));
                    if (w < 0) { if (errno == EINTR) continue; goto done; }
                    off += w;
                }
            } else if (n == 0 || (n < 0 && errno != EINTR)) {
                break;
            }
        }
        if (stdin_open && (fds[1].revents & (POLLIN | POLLHUP | POLLERR))) {
            ssize_t n = read(STDIN_FILENO, buf, sizeof(buf));
            if (n > 0) {
                ssize_t off = 0;
                while (off < n) {
                    ssize_t w = write(fd, buf + off, (size_t)(n - off));
                    if (w < 0) { if (errno == EINTR) continue; goto done; }
                    off += w;
                }
            } else if (n == 0) {
                stdin_open = 0;
                shutdown(fd, SHUT_WR);
            } else if (errno != EINTR) {
                break;
            }
        }
    }
done:
    close(fd);
    return 0;
}
