// Interop helper: the C side that requests over a response channel, in the order of Rune's client: the response
// subscription first, then the request publication that names it in `response-correlation-id`.
//
//   interop_response_requester -d <aeron dir> -c <request channel> -R <response channel> [-s <request stream>]
//                              [-r <response stream>] [-n <count>] [-f <first sequence>] [-S <len,len,...>]
//                              [-t <deadline ms>]
//
// It offers `count` requests with the pattern of interop_publisher and reads the responses: each is the request echoed,
// in order. When it has read `count` of them it prints one "summary" line, holds its publication and subscription open
// until stdin closes and then closes them. A response that is not the next one expected counts as an error.
#include "interop_response_common.h"

typedef struct
{
    size_t lengths[MAX_LENGTHS];
    int length_count;
    uint64_t first, received, errors;
    int32_t response_session_id;
    char first_error[256];
} requester_t;

static void on_response(void *clientd, const uint8_t *buffer, size_t length, aeron_header_t *header)
{
    requester_t *requester = clientd;
    aeron_header_values_t values;
    aeron_header_values(header, &values);
    requester->response_session_id = values.frame.session_id;

    uint32_t sequence = (uint32_t)(requester->first + requester->received);
    bool good = length == requester->lengths[sequence % (uint32_t)requester->length_count];
    for (size_t i = 0; good && i < length; i++)
    {
        good = buffer[i] == interop_byte(sequence, i);
    }
    requester->received++;
    if (!good && 0 == requester->errors++)
    {
        snprintf(
            requester->first_error, sizeof requester->first_error, "response %u of %zu bytes is wrong", sequence, length);
    }
}

int main(int argc, char **argv)
{
    const char *dir = NULL, *channel = NULL, *response_channel = NULL, *length_text = "100";
    int32_t stream_id = 10000, response_stream_id = 10001;
    uint64_t count = 1, sent = 0;
    int64_t deadline_ms = 60000;
    static requester_t requester;
    int opt;

    while ((opt = getopt(argc, argv, "d:c:R:s:r:n:f:S:t:")) != -1)
    {
        switch (opt)
        {
            case 'd': dir = optarg; break;
            case 'c': channel = optarg; break;
            case 'R': response_channel = optarg; break;
            case 's': stream_id = (int32_t)strtol(optarg, NULL, 10); break;
            case 'r': response_stream_id = (int32_t)strtol(optarg, NULL, 10); break;
            case 'n': count = strtoull(optarg, NULL, 10); break;
            case 'f': requester.first = strtoull(optarg, NULL, 10); break;
            case 'S': length_text = optarg; break;
            case 't': deadline_ms = strtoll(optarg, NULL, 10); break;
            default: fprintf(stderr, "bad option\n"); return 2;
        }
    }

    if (NULL == dir || NULL == channel || NULL == response_channel)
    {
        fprintf(stderr, "usage: -d dir -c request-channel -R response-channel\n");
        return 2;
    }

    requester.length_count = parse_lengths(length_text, requester.lengths);
    size_t max_length = 1;
    for (int i = 0; i < requester.length_count; i++)
    {
        max_length = requester.lengths[i] > max_length ? requester.lengths[i] : max_length;
    }

    uint8_t *buffer = malloc(max_length);
    aeron_context_t *context = NULL;
    aeron_t *aeron = NULL;
    aeron_subscription_t *subscription = NULL;
    aeron_publication_t *publication = NULL;
    aeron_fragment_assembler_t *assembler = NULL;
    char uri[CHANNEL_LENGTH];
    int status = 1;
    int64_t deadline = interop_now_ms() + deadline_ms;

    if (aeron_context_init(&context) < 0 || aeron_context_set_dir(context, dir) < 0 || aeron_init(&aeron, context) < 0 ||
        aeron_start(aeron) < 0 || aeron_fragment_assembler_create(&assembler, on_response, &requester) < 0)
    {
        fprintf(stderr, "aeron init: %s\n", aeron_errmsg());
        goto cleanup;
    }

    subscription = add_subscription(aeron, response_channel, response_stream_id, NULL, NULL, NULL, deadline);
    if (NULL == subscription)
    {
        fprintf(stderr, "response subscription: %s\n", aeron_errmsg());
        goto cleanup;
    }

    aeron_subscription_constants_t constants;
    aeron_subscription_constants(subscription, &constants);
    snprintf(uri, sizeof uri, "%s|response-correlation-id=%" PRId64, channel, constants.registration_id);
    publication = add_publication(aeron, uri, stream_id, deadline);
    if (NULL == publication)
    {
        fprintf(stderr, "request publication: %s\n", aeron_errmsg());
        goto cleanup;
    }

    while (requester.received < count)
    {
        if (sent < count && aeron_publication_is_connected(publication) &&
            aeron_subscription_is_connected(subscription))
        {
            uint32_t sequence = (uint32_t)(requester.first + sent);
            size_t length = requester.lengths[sequence % (uint32_t)requester.length_count];
            interop_fill(buffer, sequence, length);
            int64_t result = aeron_publication_offer(publication, buffer, length, NULL, NULL);
            if (result > 0)
            {
                sent++;
            }
            else if (AERON_PUBLICATION_BACK_PRESSURED != result && AERON_PUBLICATION_NOT_CONNECTED != result &&
                AERON_PUBLICATION_ADMIN_ACTION != result)
            {
                fprintf(stderr, "offer answered %" PRId64 ": %s\n", result, aeron_errmsg());
                goto cleanup;
            }
        }

        if (aeron_subscription_poll(subscription, aeron_fragment_assembler_handler, assembler, 10) <= 0)
        {
            sched_yield();
        }

        if (interop_now_ms() > deadline)
        {
            fprintf(
                stderr, "deadline: %" PRIu64 " sent, %" PRIu64 " of %" PRIu64 " answered\n",
                sent, requester.received, count);
            goto cleanup;
        }
    }

    printf(
        "{\"event\":\"summary\",\"sent\":%" PRIu64 ",\"received\":%" PRIu64 ",\"errors\":%" PRIu64
        ",\"firstError\":\"%s\",\"responseSessionId\":%d}\n",
        sent, requester.received, requester.errors, requester.first_error, requester.response_session_id);
    fflush(stdout);

    int64_t hold_deadline = interop_now_ms() + deadline_ms;
    while (!stdin_closed(50) && interop_now_ms() < hold_deadline)
    {
    }
    status = 0;

cleanup:
    if (NULL != publication)
    {
        aeron_publication_close(publication, NULL, NULL);
    }
    if (NULL != subscription)
    {
        aeron_subscription_close(subscription, NULL, NULL);
    }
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
        aeron_fragment_assembler_delete(assembler);
    }
    free(buffer);
    return status;
}
