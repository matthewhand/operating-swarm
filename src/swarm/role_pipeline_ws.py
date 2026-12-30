"""Dedicated exact conversation/stage feed; subscribers do not own execution."""
import asyncio
import json
from channels.db import database_sync_to_async
from channels.generic.websocket import AsyncWebsocketConsumer
from swarm.core.role_pipeline import subscribe, unsubscribe, replay_events
from swarm.middleware import is_shared_preview_user
from swarm.views.composer_receipts import socket_owner_is_current

class RolePipelineConsumer(AsyncWebsocketConsumer):
    async def connect(self):
        self.user=self.scope.get("user")
        self.queue=None
        self.task=None
        if (not getattr(self.user,"is_authenticated",False) or is_shared_preview_user(self.user)
                or not await database_sync_to_async(socket_owner_is_current)(self.scope,self.user)):
            await self.close(code=4401)
            return
        await self.accept()

    async def receive(self,text_data=None,bytes_data=None):
        try:
            data=json.loads(text_data or "")
            if data.get("type")=="unsubscribe":
                await self._stop()
                return
            if set(data)!={"type","agent","conversation","stage_ids"} or data["type"]!="subscribe":
                raise ValueError()
            ids=data["stage_ids"]
            if not isinstance(ids,list) or not ids or len(ids)>8 or len(set(ids))!=len(ids):
                raise ValueError()
            agent,cid=data["agent"],data["conversation"]
            if not all(isinstance(value,str) and value for value in [agent,cid,*ids]):
                raise ValueError()
        except (ValueError,TypeError,AttributeError,KeyError):
            await self.close(code=4400)
            return
        await self._stop()
        if not await self._owner_is_current():
            await self.close(code=4401)
            return
        self.queue=asyncio.Queue(maxsize=64)
        subscribe(self.user.pk,cid,agent,ids,self.queue,asyncio.get_running_loop())
        try:
            snap=await database_sync_to_async(self._snapshot)(agent,cid,ids)
        except Exception:
            await self._stop()
            await self.close(code=4403)
            return
        if not await self._owner_is_current():
            await self._stop()
            await self.close(code=4401)
            return
        await self.send(text_data=json.dumps({"type":"snapshot",**snap}))
        self.task=asyncio.create_task(self._drain(agent,cid,ids,snap["cursor"]))

    async def _owner_is_current(self):
        return await database_sync_to_async(socket_owner_is_current)(self.scope, self.user)

    def _snapshot(self,agent,cid,ids):
        from swarm.views.role_pipeline import parse_scope,snapshot
        chat=parse_scope(self.user,dict(agent=agent,conversation=cid))
        result=snapshot(chat)
        if set(ids)-{stage["id"] for stage in result["stages"]}:
            raise PermissionError()
        result["stages"]=[s for s in result["stages"] if s["id"] in ids]
        result["receipts"]=[r for r in result["receipts"] if r["stage_id"] in ids]
        return result

    async def _drain(self,agent,cid,ids,cursor):
        # Local events only wake this socket. The durable replay cursor is
        # authoritative, including commits by a different ASGI/worker process.
        # The bounded fallback reads only this mounted exact subscription.
        while True:
            if not await self._owner_is_current():
                await self.close(code=4401)
                return
            events=await database_sync_to_async(replay_events)(self.user.pk,cid,agent,ids,cursor)
            if events is None:
                await self.close(code=1013)
                return
            if events and not await self._owner_is_current():
                await self.close(code=4401)
                return
            for event in events:
                await self.send(text_data=json.dumps(event))
                cursor=event["seq"]
            if len(events)==64:
                continue
            try:
                await asyncio.wait_for(self.queue.get(),timeout=1.0)
            except asyncio.TimeoutError:
                pass

    async def _stop(self):
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task,return_exceptions=True)
            self.task=None
        if self.queue:
            unsubscribe(self.queue)
            self.queue=None

    async def disconnect(self,close_code):
        await self._stop()
