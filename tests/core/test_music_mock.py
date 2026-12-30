"""Offline regression for mock-only #2474 music core."""
import io
import unittest
import wave

from swarm.core import music_mock as music

PROVIDER = {
    "id": "local", "name": "Mock local", "kind": "heartmula",
    "base_url": "http://127.0.0.1:54321", "model": "", "credential_ref": "",
}


class MusicMockTests(unittest.TestCase):
    def setUp(self):
        self.now = [0.0]
        self.q = music.MusicQueue(clock=lambda: self.now[0])

    def test_default_genres_and_provider_validation(self):
        self.assertEqual(len(music.defaults()["genres"]), 3)
        cfg = music.settings({"providers": [PROVIDER], "genres": music.DEFAULT_GENRES})
        self.assertEqual(cfg["providers"][0]["kind"], "heartmula")
        with self.assertRaises(music.MusicInputError):
            music.settings({"providers": [{**PROVIDER, "api_key": "fictional"}]})
        with self.assertRaises(music.MusicInputError):
            music.settings({"providers": [{**PROVIDER, "base_url": "http://example.com:80"}]})
        with self.assertRaises(music.MusicInputError):
            music.settings({"providers": [{**PROVIDER, "base_url": "http://127.0.0.1:80/path"}]})
        with self.assertRaises(music.MusicInputError):
            music.settings({"providers": [{**PROVIDER, "credential_ref": "secret=fictional"}]})
        too_long = "provider_" + ("ab" * 16)
        self.assertEqual(len(too_long), 41)
        with self.assertRaises(music.MusicInputError):
            music.settings({"providers": [{**PROVIDER, "id": too_long}]})
        accepted = music.settings({"providers": [{**PROVIDER, "id": "provider_" + ("ab" * 8)}],
                                   "genres": music.DEFAULT_GENRES})
        self.assertEqual(accepted["providers"][0]["id"], "provider_" + ("ab" * 8))

    def test_multiprincipal_idor_dedupe_cancel_and_expiry(self):
        a = self.q.create("user:one", PROVIDER, music.DEFAULT_GENRES[0], "Fictional reply")
        self.assertEqual(a["status"], "queued")
        self.assertIsNone(self.q.get("user:two", a["id"]))
        self.assertEqual(self.q.create("user:one", PROVIDER, music.DEFAULT_GENRES[0], "Fictional reply")["id"], a["id"])
        self.now[0] = .3
        self.assertEqual(self.q.get("user:one", a["id"])["status"], "generating")
        self.assertEqual(self.q.cancel("user:one", a["id"])["status"], "cancelled")
        self.assertNotEqual(self.q.create("user:one", PROVIDER, music.DEFAULT_GENRES[0], "Fictional reply")["id"], a["id"])
        self.now[0] = music.TTL + 5
        self.assertIsNone(self.q.get("user:one", a["id"]))

    def test_ready_audio_and_revocation(self):
        job = self.q.create("token:one", PROVIDER, music.DEFAULT_GENRES[0], "Only fiction")
        self.now[0] = 1.0
        ready = self.q.get("token:one", job["id"])
        self.assertEqual(ready["status"], "ready")
        self.assertEqual(ready["audio_url"], "/v1/music/jobs/" + job["id"] + "/audio/")
        with wave.open(io.BytesIO(music.wav_fixture()), "rb") as audio:
            self.assertEqual(audio.getframerate(), 16000)
            self.assertEqual(audio.getnchannels(), 1)
            self.assertEqual(audio.getnframes(), 48000)
        self.q.invalidate("token:one")
        self.assertIsNone(self.q.get("token:one", job["id"]))

    def test_concurrency_budget(self):
        for i in range(music.MAX_JOBS_PER_OWNER):
            self.q.create("user:one", PROVIDER, music.DEFAULT_GENRES[0], "reply #" + str(i))
        with self.assertRaises(music.MusicInputError):
            self.q.create("user:one", PROVIDER, music.DEFAULT_GENRES[0], "over capacity")
        self.q.create("user:two", PROVIDER, music.DEFAULT_GENRES[0], "not owner one")

    def test_no_inference_dependencies(self):
        import inspect
        source = inspect.getsource(music)
        for forbidden in ("subprocess", "requests", "httpx", "docker", "torch", "urllib.request"):
            self.assertNotIn("import " + forbidden, source)


if __name__ == "__main__":
    unittest.main()
