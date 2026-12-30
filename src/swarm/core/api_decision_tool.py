"""Opt-in nonblocking decision tool for API agent recipes."""

import re

from agents import function_tool

from swarm.core.decision_question import format_decision_question


@function_tool
def prepare_operator_question(
    ask: str,
    choices: list[str],
    custom_label: str = "Other",
    replaces_message: str = "",
    replaces_version: str = "",
) -> str:
    """Prepare an inline question. Return the result verbatim as final chat text.

    This tool returns immediately and never suspends execution. Offer one to
    eight short choices; the operator can also type a custom answer or dismiss.
    Set both replacement fields only when given the exact previous message
    identity and its version from the same conversation.
    """
    ask = ask.strip()
    if (not ask or len(ask) > 1024 or not 1 <= len(choices) <= 8
            or any(not value.strip() or len(value) > 120 for value in choices)
            or len(custom_label) > 120):
        raise ValueError("Provide a question and one to eight short choices.")
    replacement = None
    if replaces_message or replaces_version:
        if (not re.fullmatch(r"[0-9a-f]{32}", replaces_message)
                or not re.fullmatch(r"[0-9a-f]{64}", replaces_version)):
            raise ValueError("Provide the original message identity and version together.")
        replacement = {"message": replaces_message, "version": replaces_version}
    return format_decision_question(
        ask=ask, choices=choices, other=custom_label, replaces=replacement,
    )


def attach_operator_question(agent):
    tools = getattr(agent, "tools", None)
    if isinstance(tools, list) and not any(getattr(tool, "name", None) == prepare_operator_question.name for tool in tools):
        tools.append(prepare_operator_question)
