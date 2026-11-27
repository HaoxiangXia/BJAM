from __future__ import annotations

import time

from .conftest import (
    layer_array,
    make_slice_request,
    upload_file,
    wait_for_job,
)


def _new_model_and_payload(client, fixture_dir, **kwargs):
    response = upload_file(client, fixture_dir / "holed_overhang.stl")
    model_id = response.json()["model_id"]
    payload = make_slice_request(model_id, **kwargs)
    return model_id, payload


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


def test_cancel_running_job_and_delete_cache(client, fixture_dir):
    _, payload = _new_model_and_payload(
        client,
        fixture_dir,
        bed=(50.0, 40.0, 20.0),
        position=(25.0, 20.0, 7.0),
        layer_height_um=10.0,  # 1400 layers: enough to cancel mid-flight
        dpi=600,
    )
    response = client.post("/api/slice/jobs", json=payload)
    assert response.status_code == 202
    job_id = response.json()["job_id"]
    job_dir = client.app.state.ctx.settings.jobs_dir / job_id
    assert job_dir.is_dir()

    # Let the worker start and write at least one layer.
    deadline = time.monotonic() + 10.0
    while time.monotonic() < deadline:
        job = client.get(f"/api/slice/jobs/{job_id}").json()
        if job["completed_layers"] > 0:
            break
        if job["status"] in {"completed", "failed"}:
            break
        time.sleep(0.02)

    response = client.delete(f"/api/slice/jobs/{job_id}")
    assert response.status_code == 200
    assert response.json() == {"deleted": True, "job_id": job_id}
    assert not job_dir.exists()
    assert client.get(f"/api/slice/jobs/{job_id}").status_code == 404
    assert client.get(f"/api/slice/jobs/{job_id}/layers/0").status_code == 404


def test_delete_completed_job_removes_layers(client, fixture_dir):
    response = upload_file(client, fixture_dir / "box.stl")
    model_id = response.json()["model_id"]
    payload = make_slice_request(
        model_id, bed=(40.0, 40.0, 20.0), position=(20.0, 20.0, 2.5), dpi=100
    )
    job_id = client.post("/api/slice/jobs", json=payload).json()["job_id"]
    job = wait_for_job(client, job_id)
    assert job["status"] == "completed"
    assert layer_array(client, job_id, 0)[0].mode == "1"

    job_dir = client.app.state.ctx.settings.jobs_dir / job_id
    assert job_dir.is_dir()
    response = client.delete(f"/api/slice/jobs/{job_id}")
    assert response.status_code == 200
    assert not job_dir.exists()
    assert client.get(f"/api/slice/jobs/{job_id}/layers/0").status_code == 404
    assert client.delete(f"/api/slice/jobs/{job_id}").status_code == 404


def test_delete_cancels_queued_job(client, fixture_dir):
    # Fill the slice pool with a long job so the next job cannot start.
    _, long_payload = _new_model_and_payload(
        client,
        fixture_dir,
        bed=(50.0, 40.0, 20.0),
        position=(25.0, 20.0, 7.0),
        layer_height_um=10.0,
        dpi=600,
    )
    long_id = client.post("/api/slice/jobs", json=long_payload).json()["job_id"]
    long_id_2 = client.post("/api/slice/jobs", json=long_payload).json()["job_id"]
    time.sleep(0.1)

    _, quick_payload = _new_model_and_payload(
        client,
        fixture_dir,
        bed=(50.0, 40.0, 20.0),
        position=(25.0, 20.0, 7.0),
        layer_height_um=1000.0,
        dpi=100,
    )
    quick = client.post("/api/slice/jobs", json=quick_payload)
    assert quick.status_code == 202
    quick_id = quick.json()["job_id"]
    assert client.get(f"/api/slice/jobs/{quick_id}").json()["status"] in {"queued", "running"}

    assert client.delete(f"/api/slice/jobs/{quick_id}").status_code == 200
    assert not (client.app.state.ctx.settings.jobs_dir / quick_id).exists()

    # Always stop the long jobs before the next test touches the shared client.
    assert client.delete(f"/api/slice/jobs/{long_id}").status_code == 200
    assert client.delete(f"/api/slice/jobs/{long_id_2}").status_code == 200
