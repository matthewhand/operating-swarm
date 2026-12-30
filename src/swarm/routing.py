"""Websocket URL routing for the swarm project.

Kept separate from ``swarm.urls`` (HTTP) so that ``swarm.asgi`` can build a
``URLRouter`` without importing the (much heavier) HTTP urlconf. Routes
mirror the clients:

- Django template UI (``templates/chat.html`` HTMx ``ws-connect``) and the
  legacy SPA path (``webui/frontend/src/lib/chatWs.ts``):

      ws(s)://<host>/ws/ai-demo/<conversation_id>/

- Whole-SPA multiplex socket (ADR-017 PR-3, REQ-925):

      ws(s)://<host>/ws/spa/

- Herdr seat-status feed, push-only:

      ws(s)://<host>/ws/herdr-status/

  Deliberately NOT on the multiplex: that socket is a strict
  per-conversation transport whose contract is that every frame is a reply to
  something the client asked for, and a Herdr pane's status belongs to no
  conversation.
"""

from django.urls import path

from swarm.browser_computer_ws import BrowserComputerConsumer
from swarm.consumers import DjangoChatConsumer
from swarm.herdr_status_ws import HerdrStatusConsumer
from swarm.role_pipeline_ws import RolePipelineConsumer
from swarm.spa_multiplex import SpaMultiplexConsumer

websocket_urlpatterns = [
    path("ws/browser-computer/", BrowserComputerConsumer.as_asgi()),
    path("ws/ai-demo/<str:conversation_id>/", DjangoChatConsumer.as_asgi()),
    path("ws/spa/", SpaMultiplexConsumer.as_asgi()),
    path("ws/herdr-status/", HerdrStatusConsumer.as_asgi()),
    path("ws/conversation-role-pipeline/", RolePipelineConsumer.as_asgi()),
]
