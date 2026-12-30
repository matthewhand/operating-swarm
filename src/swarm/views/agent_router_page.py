"""Agents page: prefer the React SPA, fall back to the Django template."""

from django.shortcuts import render

from swarm.views import web_views


@web_views.require_browser_session
def agent_router_page(request):
    root = web_views._get_frontend_path()
    if root:
        return web_views.spa_index_response(root / "index.html")
    return render(request, "agent_router.html")
