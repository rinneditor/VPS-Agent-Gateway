import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch, Mock
import sys
from types import ModuleType

folder = Path(__file__).resolve().parents[1] / "electron"
source = (folder / "initialize.py").read_text(encoding="utf8").replace(
    "# AGENT_CLI_SOURCE", (folder / "agent-cli.py").read_text(encoding="utf8"))
agent = ModuleType("bootstrap")
with patch.dict(sys.modules, fcntl=Mock(), pwd=Mock()):
    exec(compile(source, "bootstrap", "exec"), agent.__dict__)


class AgentTest(unittest.TestCase):
    def test_plan_revalidation(self):
        row = dict(current="1.0.0", latest="1.1.0", managed=True)
        with patch.dict(os.environ), patch.object(agent.os, "geteuid", return_value=123, create=True), \
                patch.object(agent, "cli_status", return_value=row), \
                patch.object(agent, "gateway_state", return_value="ready"), \
                patch.object(agent, "idle_gateway", return_value=False), \
                patch.object(agent, "install_cli") as install:
            self.assertEqual(agent.cli_main("cliInstall", "antigravity", "1.0.0", "1.1.0"), "GATEWAY_BUSY")
            self.assertEqual(agent.cli_main("cliInstall", "antigravity", "1.0.0", "1.2.0"), "CLI_CHANGED")
            row["managed"] = False
            self.assertEqual(agent.cli_main("cliInstall", "antigravity", "1.0.0", "1.1.0"), "CLI_CHANGED")
            install.assert_not_called()

    def test_missing_and_external(self):
        with TemporaryDirectory() as root, patch.object(agent, "LOCAL", Path(root)), \
                patch.object(agent, "release_version", return_value="1.1.0"), \
                patch.object(agent.shutil, "which", return_value=None) as which, \
                patch.object(agent, "installed_version", return_value="1.0.0"):
            self.assertTrue(agent.cli_status("codex")["managed"])
            which.return_value = "/usr/bin/codex"
            self.assertFalse(agent.cli_status("codex")["managed"])
