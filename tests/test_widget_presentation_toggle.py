import unittest
from dataclasses import replace
from unittest.mock import patch

from app.config import _optional_bool
from app.main import settings, widget_config


class EliaPresentationToggleTests(unittest.TestCase):
    def test_tristate(self):
        for value in ("0", "false", " OFF ", "no"):
            self.assertIs(_optional_bool(value), False)
        for value in ("1", " TRUE ", "yes", "on"):
            self.assertIs(_optional_bool(value), True)
        for value in ("", " ", "invalid", "0.0"):
            self.assertIsNone(_optional_bool(value))

    def test_widget_config_does_not_drop_explicit_false(self):
        import json

        for expected in (False, True, None):
            with patch("app.main.settings", replace(settings, elia_presentation_enabled=expected)):
                response = widget_config()
                self.assertIs(json.loads(response.body)["elia_presentation_enabled"], expected)
                self.assertEqual(response.headers["cache-control"], "no-store")
