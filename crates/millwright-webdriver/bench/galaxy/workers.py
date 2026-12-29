"""Share imported Galaxy libraries by copy-on-write on the 16 GiB host."""
import gc
import os
import socket
import sys


def main():
    path = os.environ["WORKER_SOCKET"]
    with socket.socket(socket.AF_UNIX) as sock:
        if sys.argv[1] != "serve":
            sock.connect(path)
            socket.send_fds(sock, [b"x"], [0, 1, 2])
            # Keep the launcher alive for the lifetime of the xdist gateway.
            sock.recv(1)
            return

        import galaxy_test.selenium.framework  # noqa: F401
        # These large modules are imported by the upstream Celery fixtures
        # even for external servers. Share them before starting any threads.
        import galaxy.celery.tasks  # noqa: F401
        import galaxy.datatypes.registry  # noqa: F401
        import galaxy.metadata.set_metadata  # noqa: F401
        import galaxy_test.base.workflow_fixtures  # noqa: F401
        gc.collect()
        gc.freeze()
        sock.bind(path)
        sock.listen(128)
        while True:
            conn, _ = sock.accept()
            with conn:
                if os.fork():
                    continue
                sock.close()
                _, fds, _, _ = socket.recv_fds(conn, 1, 3)
                for target, fd in enumerate(fds):
                    os.dup2(fd, target)
                    os.close(fd)
                # execnet 2.1.2's normal popen bootstrap, over its real pipes.
                from execnet.gateway_io import popen_bootstrapline
                exec(popen_bootstrapline, {"__name__": "__main__"})
                return


if __name__ == "__main__":
    main()
