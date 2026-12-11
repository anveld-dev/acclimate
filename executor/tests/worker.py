"""Start a disposable real worker for executor and behavior tests."""
import os
from pathlib import Path
import subprocess
import time

from executor.tests.sandbox import docker


def remove_volume(volume, wait=30):
    # A stopped executor removes its sandboxes, but Docker may still be finishing that
    # removal. Wait for it; a sandbox that really leaks still fails the volume removal.
    deadline = time.monotonic() + wait
    while docker("ps", "-aq", "--filter", "volume=" + volume) and time.monotonic() < deadline:
        time.sleep(1)
    docker("volume", "rm", volume)


def save_logs(container, directory):
    """Write a container's output beside the fixture logs, which are kept after a failure."""
    with open(Path(directory) / f"executor-{container[:12]}.log", "wb") as log:
        subprocess.run(["docker", "logs", container], stdout=log, stderr=subprocess.STDOUT)


def start_worker(cleanup, runner, image, token, internal, concurrency=4, log_dir=None):
    volume = docker("volume", "create")
    cleanup(remove_volume, volume)
    worker = docker("run", "-d", "--add-host", "host.docker.internal:host-gateway",
        "-v", "/var/run/docker.sock:/var/run/docker.sock", "-v", volume + ":/var/lib/acclimate-executor",
        "-e", "ACCLIMATE_PROVIDER_HTTP_HOSTS=host.docker.internal", "-e", "ACCLIMATE_SANDBOX_VOLUME=" + volume, "-e", "ACCLIMATE_EXECUTOR_TOKEN=" + token,
        "-e", f"ACCLIMATE_EXECUTOR_SERVICE=http://host.docker.internal:{internal}",
        "-e", "ACCLIMATE_SANDBOX_RUNTIME=" + os.environ.get("ACCLIMATE_SANDBOX_RUNTIME", "docker"),
        "-e", "ACCLIMATE_EXECUTOR_CONCURRENCY=" + str(concurrency),
        "-e", "ACCLIMATE_RUNNER_IMAGE=" + runner, image)
    # Let any active lease finish removing its sandbox before releasing the volume.
    cleanup(docker, "rm", worker)
    if log_dir is not None:
        # Cleanups run last-in first-out: after the stop below and before the removal above.
        cleanup(save_logs, worker, log_dir)
    cleanup(docker, "stop", "--time", "60", worker)
