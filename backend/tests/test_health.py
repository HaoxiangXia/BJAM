from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app


def test_health_contract(client):
    response = client.get("/api/health")
    assert response.status_code == 200
    payload = response.json()
    assert payload == {
        "status": "ok",
        "version": "2.0.0",
        "cascadio_available": True,
        "ocp_available": False,
    }


def test_cors_preflight_for_vite_origin(client):
    response = client.options(
        "/api/health",
        headers={
            "Origin": "http://127.0.0.1:5173",
            "Access-Control-Request-Method": "GET",
        },
    )
    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == "http://127.0.0.1:5173"


def test_health_without_lifespan_still_responds(settings):
    app = create_app(Settings(cache_dir=settings.cache_dir / "no-lifespan"))
    with TestClient(app) as test_client:
        assert test_client.get("/api/health").status_code == 200
