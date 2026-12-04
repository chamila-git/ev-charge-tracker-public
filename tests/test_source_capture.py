import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]

EXPECTED_ROUTES = {
    "space-routes/charge.tsx",
    "space-routes/api/charge/login.ts",
    "space-routes/api/charge/logout.ts",
    "space-routes/api/charge/reminder-check.ts",
    "space-routes/api/charge/start.ts",
    "space-routes/api/charge/state.ts",
    "space-routes/api/charge/stop.ts",
}

SECRET_PATTERNS = (
    re.compile(r"CHARGE_(?:PASSCODE_HASH|SESSION_SECRET|REMINDER_TOKEN)\s*=\s*[^\s#]+"),
    re.compile(r"zo_sk_[A-Za-z0-9_-]+"),
)


class SourceCaptureTests(unittest.TestCase):
    def test_expected_routes_are_present(self):
        missing = [path for path in EXPECTED_ROUTES if not (ROOT / path).is_file()]
        self.assertEqual([], missing)

    def test_routes_have_default_exports(self):
        for relative_path in EXPECTED_ROUTES:
            source = (ROOT / relative_path).read_text()
            with self.subTest(route=relative_path):
                self.assertIn("export default", source)

    def test_no_secret_values_are_committed(self):
        source_files = [
            path
            for path in ROOT.rglob("*")
            if path.is_file() and ".git" not in path.parts and path.name != ".zo_token"
        ]
        for path in source_files:
            text = path.read_text(errors="ignore")
            for pattern in SECRET_PATTERNS:
                with self.subTest(file=str(path), pattern=pattern.pattern):
                    self.assertIsNone(pattern.search(text))

    def test_live_session_data_is_not_captured(self):
        self.assertFalse((ROOT / "data/sessions.json").exists())
        self.assertTrue((ROOT / "data/sessions.example.json").is_file())


if __name__ == "__main__":
    unittest.main()
