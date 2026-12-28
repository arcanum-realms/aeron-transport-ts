// Shared by the response channel helpers: the adds of a subscription and of a publication with a deadline, the text of
// an error as a JSON string, and the check for the end of stdin.
#ifndef INTEROP_RESPONSE_COMMON_H
#define INTEROP_RESPONSE_COMMON_H

#include <poll.h>
#include <sched.h>
#include <stdbool.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "aeronc.h"
#include "interop_common.h"

#define MAX_LENGTHS 32
#define CHANNEL_LENGTH 512

static inline int parse_lengths(const char *text, size_t *lengths)
{
    int n = 0;
    char *copy = strdup(text);
    for (char *token = strtok(copy, ","); NULL != token && n < MAX_LENGTHS; token = strtok(NULL, ","))
    {
        lengths[n++] = (size_t)strtoull(token, NULL, 10);
    }
    free(copy);
    return n;
}

/* `text` without the characters that would break a JSON string. */
static inline void json_safe(char *out, size_t capacity, const char *text)
{
    size_t n = 0;
    for (; '\0' != *text && n + 1 < capacity; text++)
    {
        out[n++] = ('"' == *text || '\\' == *text || (unsigned char)*text < 0x20) ? ' ' : *text;
    }
    out[n] = '\0';
}

/* True once stdin has closed: the test is done with the helper. Does not block for more than `wait_ms`. */
static inline bool stdin_closed(int wait_ms)
{
    struct pollfd fds = { .fd = 0, .events = POLLIN };
    if (poll(&fds, 1, wait_ms) > 0)
    {
        char scratch[64];
        return read(0, scratch, sizeof scratch) <= 0;
    }
    return false;
}

static inline aeron_subscription_t *add_subscription(
    aeron_t *aeron,
    const char *channel,
    int32_t stream_id,
    aeron_on_available_image_t on_available,
    aeron_on_unavailable_image_t on_unavailable,
    void *clientd,
    int64_t deadline)
{
    aeron_async_add_subscription_t *async = NULL;
    aeron_subscription_t *subscription = NULL;
    if (aeron_async_add_subscription(
        &async, aeron, channel, stream_id, on_available, clientd, on_unavailable, clientd) < 0)
    {
        return NULL;
    }
    while (NULL == subscription)
    {
        if (aeron_async_add_subscription_poll(&subscription, async) < 0 || interop_now_ms() > deadline)
        {
            return NULL;
        }
        sched_yield();
    }
    return subscription;
}

static inline aeron_publication_t *add_publication(
    aeron_t *aeron, const char *channel, int32_t stream_id, int64_t deadline)
{
    aeron_async_add_publication_t *async = NULL;
    aeron_publication_t *publication = NULL;
    if (aeron_async_add_publication(&async, aeron, channel, stream_id) < 0)
    {
        return NULL;
    }
    while (NULL == publication)
    {
        if (aeron_async_add_publication_poll(&publication, async) < 0 || interop_now_ms() > deadline)
        {
            return NULL;
        }
        sched_yield();
    }
    return publication;
}

#endif
