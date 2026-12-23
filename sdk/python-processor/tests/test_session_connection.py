"""The session's real WebSocket while the handler is busy."""

import asyncio

from yggdrasil_processor.runner import websocket_connect


def test_the_connection_answers_pings_while_the_members_messages_wait() -> None:
    """A handler that takes a minute (a model loading) must not cost the session: dictated audio
    keeps coming, four messages a second, and the server drops who does not answer its pings."""
    from websockets.asyncio.server import ServerConnection, serve

    async def scenario() -> None:
        answered = asyncio.Event()

        async def member(connection: ServerConnection) -> None:
            for _ in range(240):  # a minute of speech
                await connection.send(b"audio")
            await asyncio.wait_for(await connection.ping(), 5)
            answered.set()
            await connection.wait_closed()

        async with serve(member, "127.0.0.1", 0) as server:
            port = server.sockets[0].getsockname()[1]
            async with websocket_connect(f"ws://127.0.0.1:{port}", {}) as socket:
                await asyncio.wait_for(answered.wait(), 10)  # nothing was received yet
                assert [await socket.recv() for _ in range(240)] == [b"audio"] * 240

    asyncio.run(scenario())
