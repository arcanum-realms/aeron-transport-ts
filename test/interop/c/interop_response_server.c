// Interop helper: the C side that answers over a response channel. It echoes every request of every requester back on a
// response publication of that requester's own, made from the correlation id of the request image.
//
//   interop_response_server -d <aeron dir> -c <request channel> -R <response channel> [-s <request stream>]
//                           [-r <response stream>] [-S <len,len,...>] [-t <deadline ms>] [-W]
//
// It keeps a prototype response publication, as Aeron's sample server does. JSON lines on stdout: "ready"; "open" and
// "close" for each requester (the correlation id of its image and the session id of its response publication); "error"
// when a response publication cannot be added; "summary" when stdin closes. The requests are checked against the pattern
// of interop_publisher (-S gives their lengths). `-W` names a correlation id that no image has, to provoke the error.
#include <pthread.h>

#include "interop_response_common.h"

#define MAX_SESSIONS 16
#define MAX_EVENTS 64

typedef struct
{
    bool used;
    int64_t correlation_id;
    int32_t session_id;
    int32_t response_session_id;
    aeron_publication_t *publication;
} session_t;

typedef struct
{
    bool available;
    int64_t correlation_id;
    int32_t session_id;
} image_event_t;

typedef struct
{
    pthread_mutex_t lock;
    image_event_t events[MAX_EVENTS];
    int event_count;
    session_t sessions[MAX_SESSIONS];
    size_t lengths[MAX_LENGTHS];
    int length_count;
    uint64_t received, errors, opened, closed;
    char first_error[256];
} server_t;

static void push_event(server_t *server, aeron_image_t *image, bool available)
{
    aeron_image_constants_t constants;
    if (aeron_image_constants(image, &constants) < 0)
    {
        return;
    }
    pthread_mutex_lock(&server->lock);
    if (server->event_count < MAX_EVENTS)
    {
        image_event_t *event = &server->events[server->event_count++];
        event->available = available;
        event->correlation_id = constants.correlation_id;
        event->session_id = constants.session_id;
    }
    pthread_mutex_unlock(&server->lock);
}

static void on_available(void *clientd, aeron_subscription_t *subscription, aeron_image_t *image)
{
    push_event(clientd, image, true);
}

static void on_unavailable(void *clientd, aeron_subscription_t *subscription, aeron_image_t *image)
{
    push_event(clientd, image, false);
}

static session_t *find_session(server_t *server, int32_t session_id)
{
    for (int i = 0; i < MAX_SESSIONS; i++)
    {
        if (server->sessions[i].used && server->sessions[i].session_id == session_id)
        {
            return &server->sessions[i];
        }
    }
    return NULL;
}

static aeron_controlled_fragment_handler_action_t on_request(
    void *clientd, const uint8_t *buffer, size_t length, aeron_header_t *header)
{
    server_t *server = clientd;
    aeron_header_values_t values;
    aeron_header_values(header, &values);
    session_t *session = find_session(server, values.frame.session_id);

    /* the image is not yet open, or the response publication does not take the message: ask for it again */
    if (NULL == session || aeron_publication_offer(session->publication, buffer, length, NULL, NULL) <= 0)
    {
        return AERON_ACTION_ABORT;
    }

    uint32_t sequence = 0;
    for (size_t i = 0; i < 4 && i < length; i++)
    {
        sequence |= (uint32_t)buffer[i] << (8 * i);
    }
    bool good = length == server->lengths[sequence % (uint32_t)server->length_count];
    for (size_t i = 4; good && i < length; i++)
    {
        good = buffer[i] == interop_byte(sequence, i);
    }
    server->received++;
    if (!good)
    {
        if (0 == server->errors++)
        {
            snprintf(server->first_error, sizeof server->first_error, "bad request %u of %zu bytes", sequence, length);
        }
    }

    return AERON_ACTION_CONTINUE;
}

int main(int argc, char **argv)
{
    const char *dir = NULL, *channel = NULL, *response_channel = NULL, *length_text = "100";
    int32_t stream_id = 10000, response_stream_id = 10001;
    int64_t deadline_ms = 60000;
    bool wrong_id = false;
    int opt;

    while ((opt = getopt(argc, argv, "d:c:R:s:r:S:t:W")) != -1)
    {
        switch (opt)
        {
            case 'd': dir = optarg; break;
            case 'c': channel = optarg; break;
            case 'R': response_channel = optarg; break;
            case 's': stream_id = (int32_t)strtol(optarg, NULL, 10); break;
            case 'r': response_stream_id = (int32_t)strtol(optarg, NULL, 10); break;
            case 'S': length_text = optarg; break;
            case 't': deadline_ms = strtoll(optarg, NULL, 10); break;
            case 'W': wrong_id = true; break;
            default: fprintf(stderr, "bad option\n"); return 2;
        }
    }

    if (NULL == dir || NULL == channel || NULL == response_channel)
    {
        fprintf(stderr, "usage: -d dir -c request-channel -R response-channel\n");
        return 2;
    }

    static server_t server;
    pthread_mutex_init(&server.lock, NULL);
    server.length_count = parse_lengths(length_text, server.lengths);

    aeron_context_t *context = NULL;
    aeron_t *aeron = NULL;
    aeron_subscription_t *subscription = NULL;
    aeron_publication_t *prototype = NULL;
    aeron_controlled_fragment_assembler_t *assembler = NULL;
    char uri[CHANNEL_LENGTH];
    int status = 1;
    int64_t deadline = interop_now_ms() + deadline_ms;

    if (aeron_context_init(&context) < 0 || aeron_context_set_dir(context, dir) < 0 || aeron_init(&aeron, context) < 0 ||
        aeron_start(aeron) < 0 || aeron_controlled_fragment_assembler_create(&assembler, on_request, &server) < 0)
    {
        fprintf(stderr, "aeron init: %s\n", aeron_errmsg());
        goto cleanup;
    }

    subscription = add_subscription(aeron, channel, stream_id, on_available, on_unavailable, &server, deadline);
    snprintf(uri, sizeof uri, "%s|response-correlation-id=prototype", response_channel);
    prototype = NULL == subscription ? NULL : add_publication(aeron, uri, response_stream_id, deadline);
    if (NULL == prototype)
    {
        fprintf(stderr, "server setup: %s\n", aeron_errmsg());
        goto cleanup;
    }

    printf("{\"event\":\"ready\"}\n");
    fflush(stdout);

    while (!stdin_closed(0))
    {
        image_event_t events[MAX_EVENTS];
        pthread_mutex_lock(&server.lock);
        int event_count = server.event_count;
        memcpy(events, server.events, sizeof(image_event_t) * (size_t)event_count);
        server.event_count = 0;
        pthread_mutex_unlock(&server.lock);

        for (int e = 0; e < event_count; e++)
        {
            if (events[e].available)
            {
                int64_t id = events[e].correlation_id + (wrong_id ? 1000000 : 0);
                snprintf(uri, sizeof uri, "%s|response-correlation-id=%" PRId64, response_channel, id);
                aeron_publication_t *publication = add_publication(
                    aeron, uri, response_stream_id, interop_now_ms() + deadline_ms);
                if (NULL == publication)
                {
                    char message[512];
                    json_safe(message, sizeof message, aeron_errmsg());
                    printf("{\"event\":\"error\",\"message\":\"%s\"}\n", message);
                    fflush(stdout);
                    continue;
                }

                aeron_publication_constants_t constants;
                aeron_publication_constants(publication, &constants);
                session_t *session = NULL;
                for (int i = 0; NULL == session && i < MAX_SESSIONS; i++)
                {
                    session = server.sessions[i].used ? NULL : &server.sessions[i];
                }
                if (NULL == session)
                {
                    fprintf(stderr, "too many sessions\n");
                    goto cleanup;
                }
                session->used = true;
                session->correlation_id = events[e].correlation_id;
                session->session_id = events[e].session_id;
                session->response_session_id = constants.session_id;
                session->publication = publication;
                server.opened++;
                printf(
                    "{\"event\":\"open\",\"correlationId\":%" PRId64 ",\"responseSessionId\":%d}\n",
                    session->correlation_id, session->response_session_id);
                fflush(stdout);
            }
            else
            {
                for (int i = 0; i < MAX_SESSIONS; i++)
                {
                    session_t *session = &server.sessions[i];
                    if (session->used && session->correlation_id == events[e].correlation_id)
                    {
                        aeron_publication_close(session->publication, NULL, NULL);
                        session->used = false;
                        server.closed++;
                        printf(
                            "{\"event\":\"close\",\"correlationId\":%" PRId64 ",\"responseSessionId\":%d}\n",
                            session->correlation_id, session->response_session_id);
                        fflush(stdout);
                    }
                }
            }
        }

        if (aeron_subscription_controlled_poll(
            subscription, aeron_controlled_fragment_assembler_handler, assembler, 10) <= 0)
        {
            sched_yield();
        }
    }

    printf(
        "{\"event\":\"summary\",\"received\":%" PRIu64 ",\"errors\":%" PRIu64 ",\"firstError\":\"%s\",\"opened\":%" PRIu64
        ",\"closed\":%" PRIu64 "}\n",
        server.received, server.errors, server.first_error, server.opened, server.closed);
    fflush(stdout);
    status = 0;

cleanup:
    if (NULL != aeron)
    {
        aeron_close(aeron);
    }
    if (NULL != context)
    {
        aeron_context_close(context);
    }
    if (NULL != assembler)
    {
        aeron_controlled_fragment_assembler_delete(assembler);
    }
    return status;
}
