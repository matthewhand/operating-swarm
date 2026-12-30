"""#2558 — LLM task names win; otherwise derive 2-3 Title-case words."""

from swarm.core.subagent_name import derive_subagent_name_from_prompt, resolve_subagent_name


def test_keeps_short_llm_task_name() -> None:
    assert resolve_subagent_name(name="Tv native", prompt="Clarify ControlsGuide logic") == "Tv native"
    assert resolve_subagent_name(name="Web controls", agent_id="sub-1") == "Web controls"
    assert resolve_subagent_name(name="Web input") == "Web input"


def test_falls_back_to_prompt_words() -> None:
    assert (
        resolve_subagent_name(prompt="Implement a fixed button placement for the composer row.")
        == "Fixed Button"
    )
    assert (
        resolve_subagent_name(name="", task="Review the login form accessibility and contrast.")
        == "Login Form"
    )
    assert derive_subagent_name_from_prompt("Capture buffer frames from the preview pipeline") == (
        "Capture Buffer"
    )


def test_rejects_id_and_persona_fallback() -> None:
    assert (
        resolve_subagent_name(
            name="sub-uuid-1",
            agent_id="sub-uuid-1",
            prompt="Inspect remote input event history for dropped keys.",
        )
        == "Remote Input"
    )
    assert (
        resolve_subagent_name(name="Codey", prompt="Write the source controls adapter notes.")
        == "Source Controls"
    )
    assert (
        resolve_subagent_name(
            name="engineer",
            role="engineer",
            prompt="Draft concept docs for the pipeline review.",
        )
        == "Concept Docs"
    )


def test_stays_within_two_or_three_words() -> None:
    derived = derive_subagent_name_from_prompt(
        "Please carefully implement the complete end-to-end web input handling path"
    )
    words = derived.split()
    assert 2 <= len(words) <= 3
