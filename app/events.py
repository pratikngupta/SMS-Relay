"""In-process publish/subscribe used to push live updates to dashboards over Server-Sent Events."""
import asyncio
import json
import logging

logger = logging.getLogger("sms_gateway")


class EventBroker:
    def __init__(self, queue_size: int = 200):
        self._subscribers: set[asyncio.Queue] = set()
        self._loop: asyncio.AbstractEventLoop | None = None
        self._queue_size = queue_size

    def bind(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop

    def subscribe(self) -> asyncio.Queue:
        queue: asyncio.Queue = asyncio.Queue(maxsize=self._queue_size)
        self._subscribers.add(queue)
        return queue

    def unsubscribe(self, queue: asyncio.Queue) -> None:
        self._subscribers.discard(queue)

    def is_subscribed(self, queue: asyncio.Queue) -> bool:
        return queue in self._subscribers

    @property
    def subscriber_count(self) -> int:
        return len(self._subscribers)

    def publish(self, event: str, data: dict | None = None) -> None:
        """Safe to call from request threads (sync endpoints run in a threadpool)."""
        if self._loop is None or self._loop.is_closed():
            return
        payload = json.dumps(data or {}, default=str)
        self._loop.call_soon_threadsafe(self._fanout, event, payload)

    def _fanout(self, event: str, payload: str) -> None:
        for queue in list(self._subscribers):
            try:
                queue.put_nowait((event, payload))
            except asyncio.QueueFull:
                # A stalled client: drop it rather than buffering without bound; it will reconnect
                self._subscribers.discard(queue)
                logger.debug("Dropped slow event subscriber")


broker = EventBroker()
