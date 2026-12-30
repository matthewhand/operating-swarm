"""Unit tests for enable_terminal_commands default and configuration on API blueprints."""

from swarm.blueprints.chatbot.blueprint_chatbot import ChatbotBlueprint
from swarm.core.blueprint_base import BlueprintBase
from swarm.core.kind_bases import ApiKindBase


class DummyBaseBlueprint(BlueprintBase):
    async def run(self, messages, **kwargs):  # noqa: ARG002
        yield {}


class DummyApiBlueprint(ApiKindBase):
    async def run(self, messages, **kwargs):  # noqa: ARG002
        yield {}


def test_blueprint_base_default_is_false():
    bp = DummyBaseBlueprint("dummy_base")
    assert bp.enable_terminal_commands is False


def test_api_kind_base_default_is_true():
    bp = DummyApiBlueprint("dummy_api")
    assert bp.enable_terminal_commands is True


def test_chatbot_terminal_default_does_not_grant_raw_host_shell(monkeypatch):
    bp = ChatbotBlueprint("api_agent")
    assert bp.enable_terminal_commands is True
    monkeypatch.setattr(bp, "_get_model_instance", lambda _name: None)
    agent = bp.create_starting_agent([])
    tool_names = [getattr(t, "name", None) or getattr(t, "__name__", "") for t in agent.tools]
    assert not any("execute_shell_command" in name for name in tool_names)


def test_chatbot_blueprint_toggle_off_via_config(monkeypatch):
    config = {
        "blueprints": {
            "api_agent": {
                "enable_terminal_commands": False,
            }
        }
    }
    bp = ChatbotBlueprint("api_agent", config=config)
    assert bp.enable_terminal_commands is False
    monkeypatch.setattr(bp, "_get_model_instance", lambda _name: None)
    agent = bp.create_starting_agent([])
    tool_names = [getattr(t, "name", None) or getattr(t, "__name__", "") for t in agent.tools]
    assert not any("execute_shell_command" in name for name in tool_names)


def test_blueprint_base_toggle_on_via_config():
    config = {
        "blueprints": {
            "dummy_base": {
                "enable_terminal_commands": True,
            }
        }
    }
    bp = DummyBaseBlueprint("dummy_base", config=config)
    assert bp.enable_terminal_commands is True


def test_make_agent_equips_shell_when_enabled(monkeypatch):
    bp = DummyApiBlueprint("dummy_api")
    assert bp.enable_terminal_commands is True
    monkeypatch.setattr(bp, "_get_model_instance", lambda _name: None)
    agent = bp.make_agent("Worker", "Instructions", tools=[])
    tool_names = [getattr(t, "name", None) or getattr(t, "__name__", "") for t in agent.tools]
    assert "execute_shell_command" in tool_names


def test_make_agent_omits_shell_when_disabled(monkeypatch):
    bp = DummyBaseBlueprint("dummy_base")
    assert bp.enable_terminal_commands is False
    monkeypatch.setattr(bp, "_get_model_instance", lambda _name: None)
    agent = bp.make_agent("Worker", "Instructions", tools=[])
    tool_names = [getattr(t, "name", None) or getattr(t, "__name__", "") for t in agent.tools]
    assert "execute_shell_command" not in tool_names


def test_string_false_opts_out_api_blueprint():
    config = {"blueprints": {"dummy_api": {"enable_terminal_commands": "false"}}}
    bp = DummyApiBlueprint("dummy_api", config=config)
    assert bp.enable_terminal_commands is False


def test_string_no_in_settings_opts_out():
    config = {"settings": {"enable_terminal_commands": "no"}}
    bp = DummyApiBlueprint("dummy_api", config=config)
    assert bp.enable_terminal_commands is False


def test_api_agents_off_opts_out():
    config = {"api_agents": {"dummy_api": {"enable_terminal_commands": "off"}}}
    bp = DummyApiBlueprint("dummy_api", config=config)
    assert bp.enable_terminal_commands is False


def test_string_zero_opts_out():
    config = {"agents": {"dummy_api": {"enable_terminal_commands": "0"}}}
    bp = DummyApiBlueprint("dummy_api", config=config)
    assert bp.enable_terminal_commands is False


def test_unrecognized_flag_keeps_kind_default():
    api = DummyApiBlueprint(
        "dummy_api",
        config={"settings": {"enable_terminal_commands": "maybe"}},
    )
    base = DummyBaseBlueprint(
        "dummy_base",
        config={"settings": {"enable_terminal_commands": "maybe"}},
    )
    assert api.enable_terminal_commands is True
    assert base.enable_terminal_commands is False


def test_string_yes_opts_in_base_blueprint():
    config = {"blueprints": {"dummy_base": {"enable_terminal_commands": "yes"}}}
    bp = DummyBaseBlueprint("dummy_base", config=config)
    assert bp.enable_terminal_commands is True


def test_blueprint_flag_beats_agent_flag():
    config = {
        "blueprints": {"dummy_api": {"enable_terminal_commands": False}},
        "agents": {"dummy_api": {"enable_terminal_commands": True}},
    }
    bp = DummyApiBlueprint("dummy_api", config=config)
    assert bp.enable_terminal_commands is False


def test_empty_agents_entry_falls_through_to_api_agents():
    config = {
        "agents": {"dummy_api": {}},
        "api_agents": {"dummy_api": {"enable_terminal_commands": False}},
    }
    bp = DummyApiBlueprint("dummy_api", config=config)
    assert bp.enable_terminal_commands is False


def test_agents_list_does_not_drop_blueprint_opt_out():
    config = {
        "agents": ["not-a-mapping"],
        "blueprints": {"dummy_api": {"enable_terminal_commands": False}},
    }
    bp = DummyApiBlueprint("dummy_api", config=config)
    assert bp.enable_terminal_commands is False


def test_make_agent_shell_schema_is_command_only(monkeypatch):
    bp = DummyApiBlueprint("dummy_api")
    monkeypatch.setattr(bp, "_get_model_instance", lambda _name: None)
    agent = bp.make_agent("Worker", "Instructions", tools=[])
    shell = next(t for t in agent.tools if getattr(t, "name", None) == "execute_shell_command")
    schema = shell.params_json_schema
    assert list(schema["properties"]) == ["command"]
    assert schema["required"] == ["command"]


def test_make_agent_does_not_duplicate_shell(monkeypatch):
    bp = DummyApiBlueprint("dummy_api")
    monkeypatch.setattr(bp, "_get_model_instance", lambda _name: None)

    class Existing:
        name = "execute_shell_command"

    agent = bp.make_agent("Worker", "Instructions", tools=[Existing()])
    names = [getattr(t, "name", None) for t in agent.tools]
    assert names.count("execute_shell_command") == 1

    class BoundShell:
        name = "execute_shell_command_tool"

    again = bp.make_agent("Worker", "Instructions", tools=[BoundShell()])
    again_names = [getattr(t, "name", None) for t in again.tools]
    assert again_names == ["execute_shell_command_tool"]


def test_json_null_opts_out_api_seat():
    config = {"blueprints": {"dummy_api": {"enable_terminal_commands": None}}}
    bp = DummyApiBlueprint("dummy_api", config=config)
    assert bp.enable_terminal_commands is False


def test_non_mapping_settings_does_not_drop_blueprint_opt_out():
    config = {
        "settings": None,
        "blueprints": {"dummy_api": {"enable_terminal_commands": "false"}},
    }
    bp = DummyApiBlueprint("dummy_api", config=config)
    assert bp.enable_terminal_commands is False


def test_non_mapping_blueprints_does_not_drop_settings_opt_out():
    config = {
        "blueprints": ["not-a-mapping"],
        "settings": {"enable_terminal_commands": "no"},
    }
    bp = DummyApiBlueprint("dummy_api", config=config)
    assert bp.enable_terminal_commands is False


def test_null_blueprint_entry_does_not_drop_settings_opt_out():
    config = {
        "blueprints": {"dummy_api": None},
        "settings": {"enable_terminal_commands": "off"},
    }
    bp = DummyApiBlueprint("dummy_api", config=config)
    assert bp.enable_terminal_commands is False


def test_non_mapping_llm_does_not_drop_blueprint_opt_out():
    config = {
        "llm": ["bad"],
        "blueprints": {"dummy_api": {"enable_terminal_commands": False}},
    }
    bp = DummyApiBlueprint("dummy_api", config=config)
    assert bp.enable_terminal_commands is False


def test_agents_without_flag_does_not_hide_api_agents_opt_out():
    config = {
        "agents": {"dummy_api": {"llm_profile": "default"}},
        "api_agents": {"dummy_api": {"enable_terminal_commands": "false"}},
    }
    bp = DummyApiBlueprint("dummy_api", config=config)
    assert bp.enable_terminal_commands is False


def test_agents_flag_still_beats_api_agents():
    config = {
        "agents": {"dummy_api": {"llm_profile": "default", "enable_terminal_commands": True}},
        "api_agents": {"dummy_api": {"enable_terminal_commands": False}},
    }
    bp = DummyApiBlueprint("dummy_api", config=config)
    assert bp.enable_terminal_commands is True

