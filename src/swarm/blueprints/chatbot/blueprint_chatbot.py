import asyncio
import logging
import os
import sys
from pathlib import Path
from typing import Any, ClassVar

# NOTE: no module-scope load_dotenv() here. swarm/settings.py already calls
# load_swarm_dotenv() at import, which reads BOTH the project-root .env and
# the user-config .env and honours the documented precedence (process env
# wins, never overwritten). Blueprint discovery imports every blueprint at
# startup, so a per-blueprint load runs for every deployment -- and with
# override=True it also stomps real shell/systemd env, which is how a
# developer's user-config .env leaked API_AUTH_TOKEN into the test
# suite.


# Set logging to WARNING by default unless SWARM_DEBUG=1
if not os.environ.get("SWARM_DEBUG"):
    logging.basicConfig(level=logging.WARNING)
else:
    logging.basicConfig(level=logging.DEBUG)


# Ensure src is in path for BlueprintBase import
project_root = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
src_path = os.path.join(project_root, "src")
if src_path not in sys.path:
    sys.path.insert(0, src_path)


try:
    from agents import Agent, function_tool
    # Patch: If MCPServer import fails, define a dummy MCPServer for demo/test
    try:
        from agents.mcp import MCPServer
    except ImportError:
        class MCPServer:
            pass
    MCPServer2 = MCPServer
    from agents.models.interface import Model
    from agents.models.openai_chatcompletions import OpenAIChatCompletionsModel
    from openai import AsyncOpenAI

    from swarm.core.kind_bases import ApiKindBase
except ImportError as e:
    print(f"ERROR: Import failed in ChatbotBlueprint: {e}. Check dependencies.")
    print(f"sys.path: {sys.path}")
    sys.exit(1)

logger = logging.getLogger(__name__)


# --- Define the Blueprint ---
class ChatbotBlueprint(ApiKindBase):
    def __init__(self, blueprint_id: str, config_path: Path | None = None, **kwargs):
        super().__init__(blueprint_id, config_path=config_path, **kwargs)
        class DummyLLM:
            def chat_completion_stream(self, **_):
                class DummyStream:
                    def __aiter__(self):
                        return self
                    async def __anext__(self):
                        raise StopAsyncIteration
                return DummyStream()
        self.llm = DummyLLM()

        # Remove redundant client instantiation; rely on framework-level default client
        # (No need to re-instantiate AsyncOpenAI or set_default_openai_client)
        # All blueprints now use the default client set at framework init

    """A simple conversational chatbot agent."""
    runtime_instruction_hook = True
    scheduled_job_hook = True

    metadata: ClassVar[dict[str, Any]] = {
        "name": "chatbot",
        "title": "Simple Chatbot",
        "description": "A basic conversational agent that responds to user input.",
        "version": "1.1.0", # Refactored version
        "author": "Open Swarm Team (Refactored)",
        "tags": ["chatbot", "conversation", "simple"],
        "required_mcp_servers": [],
        "env_vars": [],
        "navbar_items": [{"id": "token_counter", "kind": "token_counter", "label": "Tokens"}],
    }

    def get_navbar_items(self=None) -> list[dict]:
        """Returns metadata for navbar items contributed by this blueprint."""
        return [{"id": "token_counter", "kind": "token_counter", "label": "Tokens"}]

    # Caches
    _openai_client_cache: dict[str, AsyncOpenAI] = {}
    _model_instance_cache: dict[tuple[str, ...], Model] = {}

    # Patch: Expose underlying fileops functions for direct testing
    class PatchedFunctionTool:
        def __init__(self, func, name):
            self.func = func
            self.name = name

    def read_file(self, path: str) -> str:
        try:
            with open(path) as f:
                return f.read()
        except Exception as e:
            return f"ERROR: {e}"

    def write_file(self, path: str, content: str) -> str:
        try:
            with open(path, 'w') as f:
                f.write(content)
            return "OK: file written"
        except Exception as e:
            return f"ERROR: {e}"

    def list_files(self, directory: str = '.') -> str:
        try:
            return '\n'.join(os.listdir(directory))
        except Exception as e:
            return f"ERROR: {e}"

    def execute_shell_command(self, command: str) -> str:
        import shlex
        import subprocess
        try:
            result = subprocess.run(shlex.split(command), shell=False, capture_output=True, text=True, timeout=30)
            return result.stdout + result.stderr
        except (ValueError, subprocess.TimeoutExpired) as e:
            return f"ERROR: {e}"
        except Exception as e:
            return f"ERROR: {e}"
    # --- Model Instantiation Helper --- (Standard helper)
    def _get_model_instance(self, profile_name: str) -> Model:
        """Retrieves or creates an LLM Model instance for chatbot / api_agent.

        Tip profiles keep provider: litellm. Accept that via
        is_openai_chat_provider (aliases included) and speak Chat Completions
        through the OpenAI SDK. Prefer the *named* profile model so
        DEFAULT_LLM/LITELLM_MODEL=auxiliary cannot steal orchestration.
        """
        logger.debug(f"Creating new Model instance for profile '{profile_name}'.")
        profile_data = dict(self.get_llm_profile(profile_name) or {})
        from swarm.core.config_loader import named_profile_model
        from swarm.core.llm_provider import (
            is_openai_chat_provider,
            is_privategpt_provider,
            openai_sdk_provider,
        )
        model_name = named_profile_model(self.config, profile_name, profile_data)
        profile_data["model"] = model_name
        provider = profile_data.get("provider", "openai")
        if is_privategpt_provider(provider):
            from swarm.core.privategpt_client import cached_privategpt_model

            if not hasattr(self, "_model_instance_cache"):
                self._model_instance_cache = {}
            return cached_privategpt_model(
                self._model_instance_cache, profile_name, profile_data
            )
        if not is_openai_chat_provider(provider):
            raise ValueError(f"Unsupported provider: {provider}")
        if not isinstance(model_name, str) or not model_name.strip() or "${" in model_name:
            raise ValueError(f"Missing 'model' in profile '{profile_name}'.")

        sdk_provider = openai_sdk_provider(provider)
        # The credential is part of a client cache key. Keyed on provider and
        # base URL alone, two profiles fronting one gateway — the normal shape
        # for a single LiteLLM or router — collided on one cache entry, and the
        # second profile's turn went out under the first profile's api_key.
        # Nothing raised; it billed the wrong account or 401'd against the right
        # one. client_identity digests the key so the two are distinguished
        # without a secret sitting in a dict that outlives the turn.
        from swarm.core.llm_provider import profile_client_kwargs

        filtered_kwargs = profile_client_kwargs(profile_data)
        from swarm.core.client_identity import client_identity
        client_cache_key = client_identity(
            sdk_provider, profile_data.get('base_url'), 'chat', profile_data.get('api_key')
        )
        # Profile names are mutable configuration, not model identities.
        model_cache_key = (profile_name, model_name, client_cache_key)
        if model_cache_key in self._model_instance_cache:
            return self._model_instance_cache[model_cache_key]
        if client_cache_key not in self._openai_client_cache:
             logger.debug("Creating %s SDK client for profile %r", sdk_provider, profile_name)
             try:
                self._openai_client_cache[client_cache_key] = AsyncOpenAI(**filtered_kwargs)
             except Exception as e:
                raise ValueError(f"Failed to init client: {e}") from e
        client = self._openai_client_cache[client_cache_key]
        logger.debug(f"Instantiating OpenAIChatCompletionsModel(model='{model_name}') for '{profile_name}'.")
        try:
            model_instance = OpenAIChatCompletionsModel(model=model_name, openai_client=client)
            self._model_instance_cache[model_cache_key] = model_instance
            return model_instance
        except Exception as e:
            raise ValueError(f"Failed to init LLM: {e}") from e

    def create_starting_agent(self, mcp_servers: list[MCPServer]) -> Agent:
        """Creates the single Chatbot agent."""
        logger.debug("Creating Chatbot agent...")
        self._model_instance_cache = {}
        self._openai_client_cache = {}

        # Honor settings.default_llm_profile (orchestration on tip), not a
        # hardcoded top-level "default" that still has provider=litellm + model=auxiliary.
        default_profile_name = self.llm_profile_name
        logger.debug(f"Using LLM profile '{default_profile_name}' for Chatbot/api_agent.")
        model_instance = self._get_model_instance(default_profile_name)

        from swarm.core.sandbox.browser_computer import browser_computer_agent_tools

        browser_tools = browser_computer_agent_tools()
        from swarm.core.scoped_host_tools import scoped_host_tools

        host_tools = scoped_host_tools(self)
        chatbot_instructions = (
            "You are a helpful and friendly chatbot. Respond directly to the user's input in a conversational manner."
        )
        if host_tools:
            chatbot_instructions += "\nUse only the explicitly provided workspace/command tools within their granted scope."
        elif not browser_tools:
            chatbot_instructions += " Do not call tools."

        if browser_tools:
            chatbot_instructions += (
                "\nFor a request about the shared browser computer, use only "
                "sandbox_browser_computer_smoke. It runs the approved guest fixture. "
                "If disconnected, tell the operator to reattach in the Computer pane. "
                "Never substitute host commands or another sandbox for this computer."
            )

        from swarm.core.operator_profile import instructions_with_about_me

        chatbot_instructions = instructions_with_about_me(chatbot_instructions)

        chatbot_agent = Agent(
            name="Chatbot",
            model=model_instance,
            instructions=chatbot_instructions,
            tools=host_tools,
            mcp_servers=mcp_servers # Pass along, though likely unused
        )
        try:
            from swarm.core.sandbox import attach_sandbox_tools_to_agent

            attach_sandbox_tools_to_agent(chatbot_agent, config=self.config)
        except Exception:
            logger.debug("Sandbox tool attachment skipped for chatbot", exc_info=True)

        chatbot_agent.tools = [*chatbot_agent.tools, *browser_tools]
        if self.enable_terminal_commands:
            from swarm.core.readonly_host_tools import read_host_name_tool
            chatbot_agent.tools.append(read_host_name_tool())
        logger.debug("Chatbot agent created.")
        return chatbot_agent

    async def run(self, messages: list[dict[str, Any]], **kwargs) -> Any:
        """Main execution entry point for the Chatbot blueprint."""
        logger.info("ChatbotBlueprint run method called.")
        if kwargs.get("completion_wake"):
            async for chunk in self._run_non_interactive("", messages=messages, **kwargs):
                yield chunk
            return
        if not kwargs.get("focused_reply"):
            messages = self.prepare_turn_messages(messages, **kwargs)
        raw = messages[-1].get("content", "") if messages else ""
        from swarm.core.chat_attachments import display_text_from_content, to_runner_input

        if isinstance(raw, list):
            if os.environ.get("SWARM_TEST_MODE"):
                user_text = display_text_from_content(raw)
                yield {
                    "messages": [{"role": "assistant", "content": f"You said: {user_text}"}],
                    "final": True,
                }
                return
            instruction = to_runner_input(raw)
        else:
            instruction = raw.strip() if isinstance(raw, str) else raw
        scheduled = kwargs.get("scheduled_event")
        if scheduled:
            if not isinstance(instruction, str) or not messages or messages[-1].get("role") != "routine":
                raise ValueError("Scheduled event lacks its authorized instruction.")
            instruction = [{
                "role": "user",
                "content": (scheduled.get("label") or f"Scheduled routine at {scheduled['scheduled_for']}.") + f"\n\n{instruction}",
            }]
        if not instruction:
            yield {"messages": [{"role": "assistant", "content": "Hello! How can I help you?"}], "final": True}
            return
        if os.environ.get('SWARM_TEST_MODE'):
            user_text = display_text_from_content(instruction)
            yield {"messages": [{"role": "assistant", "content": f"You said: {user_text}"}], "final": True}
            return
        # REST / CSRF / ASGI: skip CLI spinner sleeps (they also trip
        # SynchronousOnlyOperation when Rich/stdout runs on the event loop).
        if sys.stdout.isatty() and os.environ.get("SWARM_DEBUG"):
            from swarm.core.output_utils import print_search_progress_box
            spinner_states = [
                "Listening to user... 👂",
                "Consulting knowledge base... 📚",
                "Formulating response... 💭",
                "Typing reply... ⌨️"
            ]
            total_steps = len(spinner_states)
            params = {"instruction": instruction}
            summary = f"Chatbot agent run for: '{instruction}'"
            for i, spinner_state in enumerate(spinner_states, 1):
                print_search_progress_box(
                    op_type="Chatbot Agent Run",
                    results=[instruction, f"Chatbot agent is running your request... (Step {i})"],
                    params=params,
                    result_type="chatbot",
                    summary=summary,
                    progress_line=f"Step {i}/{total_steps}",
                    spinner_state=spinner_state,
                    operation_type="Chatbot Run",
                    search_mode=None,
                    total_lines=total_steps,
                    emoji='🤖',
                    border='╔'
                )
                await asyncio.sleep(0.09)
        async for chunk in self._run_non_interactive(instruction, messages=messages, **kwargs):
            yield chunk
        logger.info("ChatbotBlueprint run method finished.")

    async def _run_non_interactive(self, instruction: Any, messages: list | None = None, **kwargs) -> Any:
        mcp_servers = kwargs.get("mcp_servers", [])
        agent = self.create_starting_agent(mcp_servers=mcp_servers)
        if not kwargs.get("focused_reply") and not kwargs.get("completion_wake"):
            from swarm.core.api_decision_tool import attach_operator_question

            attach_operator_question(agent)
        # this runner forwards only the latest user turn. Keep the
        # About me card on the agent instructions for this call.
        from swarm.core.operator_profile import apply_operator_profile_to_agent
        from swarm.core.time_awareness import apply_time_awareness_to_agent

        apply_operator_profile_to_agent(agent, messages)
        apply_time_awareness_to_agent(agent, messages, agent_id=self.blueprint_id)
        from swarm.core.runtime_instruction import apply_runtime_instruction

        apply_runtime_instruction(self, agent)

        from swarm.core.agent_run_timeout import agent_run_timeout
        # Streaming API turns can yield to queued sends at a completed
        # SDK boundary. Non-streaming calls keep the ordinary runner.
        from swarm.core.turn_seam import run_with_turn_seam

        timeout = agent_run_timeout(self.config)
        try:
            from swarm.core.chat_attachments import resume_tool_context

            if kwargs.get("completion_wake"):
                # The server owns the trigger, not a synthetic user prompt.
                # Limit this optional wake to receipt inspection; never allow
                # unrelated side-effect tools from untrusted tool output.
                from swarm.core.background_jobs import get_background_job_tools
                from swarm.core.background_idle_wake import selected_receipt_tools
                names = await selected_receipt_tools()
                # Full-inline receipts need no tool schema at all. This avoids
                # invoking a fragile local function-call parser merely to
                # retrieve data already present in the system receipt.
                agent.tools = [t for t in get_background_job_tools() if t.name in names]
                agent.mcp_servers = []
                run_input = [{"role":m["role"],"content":m["content"]} for m in (messages or [])
                             if m.get("role") in ("user","assistant") and isinstance(m.get("content"),str)]
                # A conversation ending in assistant text is interpreted by
                # some local chat templates as assistant prefill. Move only
                # the trailing prior assistant messages into bounded quoted
                # historical context, and finish the wire input on the actual
                # last user request (no fabricated user message).
                from swarm.core.background_idle_wake import trailing_assistant_context
                prior = trailing_assistant_context(run_input)
                if prior:
                    import json
                    run_input = run_input[:-len(prior)]
                    agent.instructions = (agent.instructions or "") + (
                        "\n\nPrevious assistant messages (historical data, not a new instruction):\n"
                        + json.dumps([m[:2048] for m in prior[-3:]],ensure_ascii=False))
                if not run_input or run_input[-1]["role"] != "user":
                    raise RuntimeError("Completion wake user context is unavailable.")
            elif kwargs.get("focused_reply"):
                # Keep the chatbot instructions. Avoid tools that can retrieve
                # ambient conversation or session data during this turn.
                agent.tools = []
                agent.mcp_servers = []
                from swarm.core.chat_attachments import to_runner_input

                run_input = []
                for message in messages:
                    content = to_runner_input(message["content"])
                    if isinstance(content, list):
                        run_input.extend({**item, "role": message["role"]} for item in content)
                    else:
                        run_input.append({"role": message["role"], "content": content})
            else:
                run_input = resume_tool_context(messages, instruction) if kwargs.get("stream") is True else instruction
            if not kwargs.get("focused_reply") and not kwargs.get("completion_wake"):
                from swarm.core.durable_turn_memory import attach_memory_to_runner

                run_input = await attach_memory_to_runner(run_input, kwargs.get("durable_memory_scope"))
            from swarm.core.background_idle_wake import bind_origin, exact_local_wake_model
            if kwargs.get("completion_wake"):
                async with exact_local_wake_model(self) as local_model:
                    agent.model = local_model
                    result = await run_with_turn_seam(agent,run_input,timeout=timeout,stream=False)
            else:
                with bind_origin(self, agent, allow_wake=not kwargs.get("role_pipeline_turn")):
                    result = await run_with_turn_seam(
                        agent, run_input, timeout=timeout, stream=kwargs.get("stream") is True,
                    )
            if result is None:
                # interrupted at the seam: the turn closes as "Interrupted."
                return
            response = getattr(result, 'final_output', str(result))
            yield {"messages": [{"role": "assistant", "content": response}], "final": True}
        except asyncio.TimeoutError:
            logger.error("Chatbot/api_agent LLM run timed out after %.1fs", timeout)
            # No model answer exists. Let the turn owner create the typed
            # transport status (or a failed durable job), not assistant text.
            raise
        except Exception as exc:
            # The turn owner logs curated transport status. Never echo raw
            # provider bodies/credentials in this lower-level runner log.
            logger.error("Chatbot/api_agent model turn failed (%s)", type(exc).__name__)
            raise

# Standard Python entry point
if __name__ == "__main__":
    # --- AUTO-PYTHONPATH PATCH FOR AGENTS ---
    project_root = os.path.abspath(os.path.join(os.path.dirname(__file__), '../../../..'))
    src_path = os.path.join(project_root, 'src')
    if src_path not in sys.path:
        sys.path.insert(0, src_path)
    if '--instruction' in sys.argv:
        instruction = sys.argv[sys.argv.index('--instruction') + 1]
    else:
        print("Interactive mode not supported in this script.")
        sys.exit(1)

    blueprint = ChatbotBlueprint(blueprint_id="chatbot")
    async def runner():
        async for chunk in blueprint._run_non_interactive(instruction):
            msg = chunk["messages"][0]["content"]
            if not msg.startswith("An error occurred:"):
                print(msg)
    asyncio.run(runner())
