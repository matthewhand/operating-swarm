"""Authenticated, separately bound native Paperclip Inbox API."""
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView
from rest_framework.exceptions import NotFound, ValidationError
from swarm.core import paperclip_inbox, remotes
from swarm.views.avatar_work import board


def _response(data, status=200):
    return Response(data,status=status,headers={"Cache-Control":"private, no-store"})


class PaperclipInboxView(APIView):
    permission_classes=[IsAuthenticated]

    def _spec(self,remote_id):
        spec=board(remote_id,remotes.load_raw_config()[0])
        if spec.kind!="paperclip":
            raise NotFound()
        return spec

    def get(self,request,remote_id):
        spec=self._spec(remote_id)
        try:
            client=paperclip_inbox.open_inbox(request.user,spec)
            if ref:=request.query_params.get("ref"):
                return _response({"bound":True,"item":client.detail(ref)})
            return _response(client.list(request.query_params.get("tab","mine"),request.query_params.get("page")))
        except paperclip_inbox.InboxUnbound as exc:
            return _response({"bound":False,"code":exc.code,"detail":str(exc),
                              "native_link":paperclip_inbox.native_board_link(spec)})
        except paperclip_inbox.InboxError as exc:
            return _response({"bound":False,"code":exc.code,"detail":str(exc),
                              "native_link":paperclip_inbox.native_board_link(spec)},exc.status)

    def post(self,request,remote_id):
        spec=self._spec(remote_id)
        body=request.data
        if (not isinstance(body,dict) or not set(body).issubset({"ref","action","note"})
                or not isinstance(body.get("ref"),str) or not isinstance(body.get("action"),str)):
            raise ValidationError("Review one native Inbox item and select one action.")
        try:
            client=paperclip_inbox.open_inbox(request.user,spec)
            return _response(client.action(body["ref"],body["action"],body.get("note","")))
        except paperclip_inbox.InboxError as exc:
            return _response({"confirmed":False,"code":exc.code,"detail":str(exc),
                              "native_link":paperclip_inbox.native_board_link(spec)},exc.status)
