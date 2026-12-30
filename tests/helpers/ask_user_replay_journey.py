"""Synthetic operator question journey through the real SDK and Swarm tool."""
from agents import Agent, Runner, ModelSettings, RunConfig
from agents.models.openai_chatcompletions import OpenAIChatCompletionsModel
from swarm.core.ask_user import AskUserSession, as_function_tools, install_ask_user_session, reset_ask_user_session, question_event

async def run_question(client, model_name):
    events = []
    async def elicit(question):
        events.append(question_event(question, agent_id="fixture-agent"))
        return "blue"
    session=AskUserSession(agent_id="fixture-agent",elicit_fn=elicit)
    agent=Agent(name="fixture-agent",instructions="Use ask_user exactly once to ask 'Which color?' with choices red,blue and other 'Other'. After tool returns, respond only with the chosen color.",tools=as_function_tools(),model=OpenAIChatCompletionsModel(model=model_name,openai_client=client),model_settings=ModelSettings(temperature=0,tool_choice="ask_user",parallel_tool_calls=False,max_tokens=256,extra_body={"seed":17}))
    token=install_ask_user_session(session)
    try:
        result=await Runner.run(agent,"Ask me which color to use.",max_turns=3,run_config=RunConfig(tracing_disabled=True))
    finally:
        reset_ask_user_session(token)
    assert len(events)==1
    assert events[0]["ask"]=="Which color?"
    assert events[0]["choices"]==["red","blue"]
    assert result.final_output.strip().lower()=="blue"
    assert session.outstanding==0
    return events, result.final_output
