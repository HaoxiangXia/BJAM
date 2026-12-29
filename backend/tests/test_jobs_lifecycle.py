from __future__ import annotations

import time
from dataclasses import replace
from threading import Event, Thread

import pytest

from app.config import Settings
from app.core.job_manager import JobManager, SliceValidationError
from app.core.loader import ModelStore
from app.core.transform import TransformSpec
from app.schemas import SliceJobRequest

from .conftest import (
    layer_array,
    make_slice_request,
    upload_file,
    wait_for_job,
)


def _long_payload(client, fixture_dir):
    response = upload_file(client, fixture_dir / "tall.stl")
    assert response.status_code == 200, response.text
    model_id = response.json()["model_id"]
    return make_slice_request(
        model_id,
        bed=(50.0, 40.0, 100.0),
        position=(25.0, 20.0, 50.0),
        layer_height_um=20.0,
        dpi=1200,
    )


def _wait_for_removal(directory):
    deadline = time.monotonic() + 5
    while directory.exists() and time.monotonic() < deadline:
        time.sleep(0.01)
    assert not directory.exists()


def test_job_404_and_layer_bounds(client, fixture_dir):
    assert client.get("/api/slice/jobs/job_deadbeef").status_code == 404
    missing = make_slice_request("mdl_deadbeef", dpi=100)
    assert client.post("/api/slice/jobs", json=missing).status_code == 404
    response = upload_file(client, fixture_dir / "box.stl")
    model_id = response.json()["model_id"]
    payload = make_slice_request(
        model_id, bed=(40.0, 40.0, 20.0), position=(20.0, 20.0, 2.5), dpi=100
    )
    job_id = client.post("/api/slice/jobs", json=payload).json()["job_id"]
    job = wait_for_job(client, job_id)
    assert job["status"] == "completed"
    assert client.get(f"/api/slice/jobs/{job_id}/layers/{job['total_layers']}").status_code == 404
    assert client.get(f"/api/slice/jobs/{job_id}/layers/-1").status_code == 404
    assert client.get("/api/slice/jobs/job_deadbeef/layers/0").status_code == 404


def test_cancel_running_job_and_remove_directory(client, fixture_dir):
    payload = _long_payload(client, fixture_dir)
    response = client.post("/api/slice/jobs", json=payload)
    assert response.status_code == 202
    job_id = response.json()["job_id"]
    job_dir = client.app.state.ctx.settings.jobs_dir / job_id
    assert job_dir.is_dir()

    deadline = time.monotonic() + 15.0
    saw_progress_while_active = False
    while time.monotonic() < deadline:
        job = client.get(f"/api/slice/jobs/{job_id}").json()
        if job["status"] in {"queued", "running"}:
            assert job["layers_meta"] == [], job
            if job["completed_layers"] > 0:
                saw_progress_while_active = True
        if job["completed_layers"] > 0:
            break
        if job["status"] in {"completed", "failed"}:
            break
        time.sleep(0.02)
    assert job["status"] in {"running", "completed"}, job
    assert saw_progress_while_active, job

    response = client.delete(f"/api/slice/jobs/{job_id}")
    assert response.status_code == 200
    assert response.json() == {"deleted": True, "job_id": job_id}
    _wait_for_removal(job_dir)
    # Deleted jobs are gone from the registry (contract §5 allows 404).
    assert client.get(f"/api/slice/jobs/{job_id}").status_code == 404
    assert client.get(f"/api/slice/jobs/{job_id}/layers/0").status_code == 404


def test_queued_cancel_is_immediate_and_running_writer_owns_its_output(tmp_path, fixture_dir):
    started, finish = Event(), Event()

    class BlockingEngine:
        engine_name = "python"

        def slice(self, mesh, transform, spec):
            started.set()
            assert finish.wait(5)
            (spec.output_dir / "writer-exited").touch()
            return iter(())

    settings = Settings(cache_dir=tmp_path, slice_workers=1)
    model, _ = ModelStore(settings).open_path(fixture_dir / "box.stl")
    request = SliceJobRequest.model_validate(make_slice_request(model.model_id, dpi=100))
    transform = TransformSpec.from_payload(request.transform)
    manager = JobManager(settings, BlockingEngine())
    try:
        running = manager.prepare(model, request)
        manager.submit(running, model.mesh, transform)
        assert started.wait(2)
        queued = manager.prepare(model, request)
        manager.submit(queued, model.mesh, transform)
        upload = settings.tmp_dir / "in-flight.stl"
        upload.touch()
        JobManager(settings).shutdown()
        assert upload.is_file() and running.job_dir.is_dir() and queued.job_dir.is_dir()

        before = time.monotonic()
        assert manager.delete(queued.job_id)
        assert time.monotonic() - before < 1
        assert not queued.job_dir.exists()
        assert manager.delete(running.job_id)
        assert running.job_dir.is_dir()
        assert manager.get(running.job_id) is None
    finally:
        finish.set()
        manager.shutdown()
    assert not running.job_dir.exists()


def test_job_layer_and_disk_limits(tmp_path, fixture_dir):
    settings = Settings(cache_dir=tmp_path, max_job_layers=1, max_job_disk_bytes=1)
    model, _ = ModelStore(settings).open_path(fixture_dir / "box.stl")
    request = SliceJobRequest.model_validate(make_slice_request(model.model_id, dpi=100))
    manager = JobManager(settings)
    try:
        with pytest.raises(SliceValidationError, match="单任务上限"):
            manager.prepare(model, request)
    finally:
        manager.shutdown()

    manager = JobManager(replace(settings, max_job_layers=100))
    try:
        job = manager.prepare(model, request)
        manager.submit(job, model.mesh, TransformSpec.from_payload(request.transform))
        job.future.result(timeout=5)
        assert job.status == "failed" and "磁盘上限" in job.error
        assert not job.job_dir.exists()
    finally:
        manager.shutdown()


def test_delete_completed_job_removes_layers(client, fixture_dir):
    response = upload_file(client, fixture_dir / "box.stl")
    model_id = response.json()["model_id"]
    payload = make_slice_request(
        model_id, bed=(40.0, 40.0, 20.0), position=(20.0, 20.0, 2.5), dpi=100
    )
    job_id = client.post("/api/slice/jobs", json=payload).json()["job_id"]
    job = wait_for_job(client, job_id)
    assert job["status"] == "completed"
    assert len(job["layers_meta"]) == job["total_layers"]
    assert [item["index"] for item in job["layers_meta"]] == list(range(job["total_layers"]))
    assert layer_array(client, job_id, 0)[0].mode == "1"

    job_dir = client.app.state.ctx.settings.jobs_dir / job_id
    assert job_dir.is_dir()
    response = client.delete(f"/api/slice/jobs/{job_id}")
    assert response.status_code == 200
    _wait_for_removal(job_dir)
    assert client.get(f"/api/slice/jobs/{job_id}/layers/0").status_code == 404
    assert client.delete(f"/api/slice/jobs/{job_id}").status_code == 404


def test_export_read_lease_blocks_cleanup_after_registry_removal(tmp_path, fixture_dir):
    settings = Settings(cache_dir=tmp_path, run_id="lease-test")
    model, _ = ModelStore(settings).open_path(fixture_dir / "box.stl")
    request = SliceJobRequest.model_validate(make_slice_request(model.model_id, dpi=100))
    manager = JobManager(settings)
    try:
        record = manager.prepare(model, request)
        manager.submit(record, model.mesh, TransformSpec.from_payload(request.transform))
        record.future.result(timeout=10)
        assert record.status == "completed"

        deletion_done = Event()

        def delete_job() -> None:
            assert manager.delete(record.job_id) is True
            deletion_done.set()

        # The export route holds this lease while the ZIP worker reads layers.
        with manager.read_lease(record.job_id):
            thread = Thread(target=delete_job)
            thread.start()
            deadline = time.monotonic() + 2.0
            while manager.get(record.job_id) is not None and time.monotonic() < deadline:
                time.sleep(0.01)
            assert manager.get(record.job_id) is None
            assert not deletion_done.wait(0.1)
            assert record.job_dir.exists()

        thread.join(timeout=5)
        assert deletion_done.is_set()
        assert not record.job_dir.exists()
    finally:
        manager.shutdown()
