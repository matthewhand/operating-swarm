"""The generated conversation title obeys a cap the prompt cannot enforce.

`agent_sessions.perform_session_retitle` already runs OFF the request path on a
daemon thread and already refuses to overwrite a curated title, so the parts of
"auto-label after the first prompt" that cost the operator latency are on main.
What was not is the LENGTH: the prompt asked for three to five words, and
nothing checked the answer. A model that ignored the ask produced a twelve-word
sentence, and `perform_session_retitle` clipped it to 80 characters and stored
it — so the rail drew it on one row, and the same string became the row's
tooltip and its accessible name.

These are the shapes that reach the UI, and what each one must become:

  1. a chatty answer is CLIPPED, not stored whole;
  2. the clip keeps the HEAD of the noun phrase (its first words), because that
     is where the name is — the tail of a long answer is the part that was
     never the name;
  3. the clip does not leave a function word hanging, because "Deploy the
     billing service **to**" is what truncation reliably produces;
  4. and it does not over-trim: a title that was already short and ends in a
     preposition on purpose is untouched — the trim belongs to the clip, so
     "Talk to Grok" stays "Talk to Grok";
  5. extra lines, wrapping quotes and markdown are removed, because the string
     is also a one-line row label;
  6. an answer with no words in it falls back to the deterministic opener
     rather than to an empty title, which the picker would draw as a blank row;
  7. and the whole thing is proved where it is STORED, not only where it is
     generated — a caller that replaces the generator must not be able to write
     a twelve-word title into the column.

FAIL-BEFORE: `canonical_title` did not exist, and cases 1-6 have no answer that
could be produced. Case 7 fails on the pre-change tree for the same reason: a
chatty generator's answer was stored at 80 characters, twelve words and all.
"""

from django.contrib.auth import get_user_model

from swarm.core.llm_assist import (
    TITLE_CHAR_MAX,
    TITLE_WORD_MAX,
    canonical_title,
    generate_session_title,
)


def _user(db, name="title-op"):
    return get_user_model().objects.create_user(username=name, password="pw")


#: The cap as the OPERATOR stated it, spelled out here rather than read from
#: ``TITLE_WORD_MAX``. Asserting ``len(title.split()) <= TITLE_WORD_MAX`` is a
#: checker comparing its input against its own output: raising the constant
#: moves the bound with it and the suite stays green with the cap gone. A
#: mutation that sets ``TITLE_WORD_MAX = 40`` proves the difference, and it is
#: the reason this number is a literal in the test.
TITLE_WORDS_ALLOWED = 5


def test_a_chatty_answer_is_clipped_to_the_word_cap():
    chatty = (
        "Deploy the billing service to staging and update the changelog for the release"
    )
    title = canonical_title(chatty, "fallback")
    assert len(title.split()) <= TITLE_WORDS_ALLOWED, (
        f"a model that ignored the word cap produced {len(title.split())} words: {title!r}"
    )
    # And the constant the code reads is the number the operator was given.
    assert TITLE_WORD_MAX == TITLE_WORDS_ALLOWED, (
        f"the enforced cap is {TITLE_WORD_MAX}, not the {TITLE_WORDS_ALLOWED} "
        "the prompt promises"
    )


def test_the_clip_keeps_the_head_of_the_phrase():
    title = canonical_title(
        "Rewrite the ingestion pipeline so that events are batched before writes",
        "fallback",
    )
    assert title.split()[0] == "Rewrite", (
        f"the clip dropped the noun the title was naming: {title!r}"
    )
    assert "ingestion" in title, f"the clip cut away the subject: {title!r}"


def test_the_clip_leaves_no_function_word_hanging():
    title = canonical_title(
        "Deploy the billing service to staging and update the changelog",
        "fallback",
    )
    assert not title.split()[-1].lower() in {"to", "for", "the", "and", "of"}, (
        f"truncation left a dangling function word: {title!r}"
    )


def test_a_title_under_the_cap_is_returned_whole():
    # The trim above is for the ARTEFACT of clipping, so it must not run on a
    # title the clip did not touch. A trim that cannot tell an intentional
    # function word from a truncation artefact will eat the last word of any
    # title that happens to end in one, which is a real title replaced by a
    # worse one.
    #
    # "Talk to Grok" and "Talk to" are the synthetic part: no model produces a
    # title ending in a bare preposition, and that is exactly why the scope of
    # the trim has to be pinned by a test rather than left to inspection.
    for raw in ("Talk to Grok", "Talk to", "Ready To Ship", "Set up billing"):
        assert canonical_title(raw, "fallback") == raw, f"raw={raw!r}"


def test_internal_whitespace_is_collapsed_to_one_line():
    # A model that emits a double space, a tab or a padded line would put the
    # gap straight into a one-line row label, a tooltip and an accessible name.
    for raw, expected in {
        "Billing  service": "Billing service",
        "Billing\tservice": "Billing service",
        " Billing service \n more ": "Billing service",
    }.items():
        assert canonical_title(raw, "fallback") == expected, f"raw={raw!r}"


def test_a_carriage_return_cannot_reach_the_stored_title():
    # `\r` is invisible in a rendered row and survives a naive line split, so
    # a CRLF answer must not smuggle one into the column. A CRLF IS a line
    # break, so the first-line rule applies exactly as it does for `\n`.
    title = canonical_title("Billing service\r\nand a second line", "fallback")
    assert "\r" not in title, f"a carriage return reached the title: {title!r}"
    assert title == "Billing service"


def test_extra_lines_quotes_and_markdown_are_removed():
    cases = {
        '"Billing service"\n\nThis covers the new integration.': "Billing service",
        "**Billing service**": "Billing service",
        "`billing service`": "billing service",
        "  Billing service  \n": "Billing service",
        "Billing service.": "Billing service",
        # The FIRST line wins, so a note below the title can never become the
        # row's name. The converse is a known limit rather than a claim: a
        # model that puts a lead-in on line one ("Here is a title:") has that
        # lead-in taken as the title. Guessing which line is the answer would
        # mean guessing the model's formatting, and the word cap already bounds
        # how much of a wrong answer can reach the column.
        "Here is a title:\nBilling service": "Here is a title",
    }
    for raw, expected in cases.items():
        assert canonical_title(raw, "fallback") == expected, f"raw={raw!r}"


def test_the_character_cap_bites_when_the_words_are_long():
    # The word cap and the character cap are two bounds, not one: five words
    # can still be ninety characters. `TITLE_CHAR_MAX` matches the width of
    # `ChatConversation.title`, so a title that overruns it is a row that
    # overruns its own column.
    long_title = canonical_title(
        "Incomprehensibility Unconstitutionally Disproportionateness "
        "Indefinitableness Irrefutability",
        "fallback",
    )
    # The input is five words and 92 characters — under the word cap, over the
    # character cap. Without this the two bounds could be one and nothing
    # would notice.
    assert len("Incomprehensibility Unconstitutionally Disproportionateness "
               "Indefinitableness Irrefutability") > TITLE_CHAR_MAX
    assert len(long_title) <= TITLE_CHAR_MAX, (
        f"a {len(long_title)}-character title exceeds the column: {long_title!r}"
    )


def test_an_answer_with_no_words_falls_back_instead_of_storing_nothing():
    for raw in ("", "   ", "***", "...", "—", "\n\n"):
        assert canonical_title(raw, "How to build web") == "How to build web", f"raw={raw!r}"
    # And with nothing to fall back to, it is empty rather than a placeholder
    # glyph the picker would have to special-case.
    assert canonical_title("***", "") == ""


def test_the_stored_title_is_capped_not_only_the_returned_one(db, monkeypatch):
    """The property is about the COLUMN, so it is asserted on the column.

    Replacing the generator is how a future caller could reintroduce a long
    title, so this drives the real write path rather than the helper.
    """
    from swarm.core import agent_sessions
    from swarm.models import ChatConversation

    monkeypatch.setenv("SWARM_LLM_ASSIST", "1")
    monkeypatch.setattr(
        "swarm.core.llm_assist.tiny_chat",
        lambda *args, **kwargs: (
            "Please title this conversation about migrating the payment provider "
            "integration across the three regional databases"
        ),
    )

    owner = _user(db, "title-cap-owner")
    chat = ChatConversation.objects.create(
        student=owner,
        conversation_id="agt-jeeves-titlecap",
        title="",
        agent_id="jeeves",
    )
    agent_sessions.perform_session_retitle(
        chat.conversation_id,
        messages=[{"role": "user", "content": "migrate the payment provider"}],
    )

    chat.refresh_from_db()
    assert chat.title, "a retitled session must never be left with no title"
    assert len(chat.title.split()) <= TITLE_WORDS_ALLOWED, (
        f"the stored title is {len(chat.title.split())} words: {chat.title!r}"
    )
    assert len(chat.title) <= TITLE_CHAR_MAX
    assert "\n" not in chat.title, f"a one-line row cannot render a newline: {chat.title!r}"


def test_generate_session_title_names_in_as_few_words_as_possible(monkeypatch):
    """The prompt asks for the short form AND the answer is put through the cap.

    Both halves matter and they are different tests: a prompt that says "as few
    words as possible" is a request, and only the second half is a guarantee.
    """
    monkeypatch.setenv("SWARM_LLM_ASSIST", "1")
    monkeypatch.setattr(
        "swarm.core.llm_assist.tiny_chat",
        lambda *args, **kwargs: "Billing integration",
    )
    title = generate_session_title([{"role": "user", "content": "wire up billing"}])
    assert title == "Billing integration"
    assert len(title.split()) <= TITLE_WORDS_ALLOWED


def test_generate_session_title_falls_back_when_the_model_raises(monkeypatch):
    """A dead model must not cost the operator the name.

    The retitle already runs off the request path, so nothing here is on a
    latency path — but a chat that loses its name because a provider was down
    is still a chat the operator cannot find again.
    """
    monkeypatch.setenv("SWARM_LLM_ASSIST", "1")

    def boom(*args, **kwargs):
        raise RuntimeError("provider unreachable")

    monkeypatch.setattr("swarm.core.llm_assist.tiny_chat", boom)
    title = generate_session_title(
        [{"role": "user", "content": "how do I deploy the flask app tonight"}]
    )
    # The opener's first four words. Lower-cased past the first character
    # because the pre-existing fallback builder uses ``str.capitalize``, which
    # is not title case — that wart is unchanged here and is not this
    # requirement's business, so the assertion pins the words and not the case.
    assert title.lower() == "how do i deploy", (
        f"the fallback should be derived from the opener, got {title!r}"
    )
    assert len(title.split()) <= TITLE_WORDS_ALLOWED