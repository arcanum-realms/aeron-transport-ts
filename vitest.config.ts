import { defineConfig } from 'vitest/config';

// The ported Aeron system tests (phase 3, D115) use the fixed ports and multicast groups of the Java tests (`localhost:24325`,
// `224.20.30.39:24326`, ...). Two of them at once would bind one port or see each other's multicast receivers (a flow control
// test counts the receivers of its group), so they run one file at a time in a project of their own. The rest run in parallel
// and use free ports.
const SERIAL_PORT_TESTS = [
    'test/extra/driver/media/UdpChannelTransportMulticastExtraTest.test.ts',
    'test/system/ChannelEndpointStatusTest.test.ts',
    'test/system/MaxFlowControlStrategySystemTest.test.ts',
    'test/system/MdsAndMdcInteractionTest.test.ts',
    'test/system/MinFlowControlSystemTest.test.ts',
    'test/system/MultiDestinationCastTest.test.ts',
    'test/system/MultiDestinationCastWithoutSpyExtraTest.test.ts',
    'test/system/MultiDestinationSubscriptionTest.test.ts',
    'test/system/MultiDriverTest.test.ts',
    'test/system/MultipleMulticastsSubscriptionsTest.test.ts',
    'test/system/MulticastProbeTest.test.ts',
    'test/system/PubAndSubTest.test.ts',
    'test/system/ResponseChannelsTest.test.ts',
    'test/system/TaggedFlowControlSystemTest.test.ts',
];

// The bench gate's end-to-end test times real benches: another test file beside it is noise in its numbers. It has a project
// of its own that starts when the others are done (`groupOrder`).
const BENCH_GATE_TESTS = ['test/extra/bench/GateEndToEndTest.test.ts'];

// The allocation tests of the per-message and duty cycle paths once more, with V8's inlining off (test/support/noInlining.ts).
// Not here: the files whose cases pass a `long` above 2^31 straight to or from a call, which is a heap number by nature then
// (spec D127), and the long ones of the image and the publications (EndToEndAllocationTest offers and polls).
const NO_INLINING_TESTS = [
    'test/extra/agrona/AgentAllocationTest.test.ts',
    'test/extra/agrona/AgentRunnerBatchingAllocationTest.test.ts',
    'test/extra/agrona/CollectionsHotPathAllocationTest.test.ts',
    'test/extra/agrona/HashSetsHotPathAllocationTest.test.ts',
    'test/extra/client/AssemblersHotPathAllocationTest.test.ts',
    'test/extra/client/ClientConductorAllocationTest.test.ts',
    'test/extra/client/command/CommandFlyweightsHotPathAllocationTest.test.ts',
    'test/extra/client/logbuffer/LogBufferHotPathAllocationTest.test.ts',
    'test/extra/client/logbuffer/TermReadersHotPathAllocationTest.test.ts',
    'test/extra/client/protocol/FlyweightsHotPathAllocationTest.test.ts',
    'test/extra/driver/ClientCommandAdapterAllocationTest.test.ts',
    'test/extra/driver/CongestionFlowControlExtraTest.test.ts',
    'test/extra/driver/DataPacketDispatcherAllocationTest.test.ts',
    'test/extra/driver/DriverConductorAllocationTest.test.ts',
    'test/extra/driver/EndToEndAllocationTest.test.ts',
    'test/extra/driver/LossRetransmitExtraTest.test.ts',
    'test/extra/driver/media/EndpointsHotPathAllocationTest.test.ts',
    'test/extra/driver/media/UdpChannelTransportSendAllocationTest.test.ts',
    'test/extra/driver/MulticastFlowControlAllocationTest.test.ts',
    'test/extra/driver/NetworkPublicationAllocationTest.test.ts',
    'test/extra/driver/PublicationImageAllocationTest.test.ts',
    'test/extra/driver/PublicationImageLossAllocationTest.test.ts',
    'test/extra/driver/PublicationImageTimestampAllocationTest.test.ts',
    'test/extra/driver/status/DriverStatusSharedAllocationTest.test.ts',
];

const common = {
    // test/interop needs the Aeron C build: it has its own config and script (`npm run test:interop`)
    exclude: ['test/scripts/fixtures/**', 'test/interop/**', 'node_modules/**'],
    testTimeout: 10_000,
};

export default defineConfig({
    test: {
        projects: [
            {
                extends: true,
                test: {
                    name: 'parallel',
                    include: ['test/**/*.test.ts'],
                    ...common,
                    exclude: [...common.exclude, ...SERIAL_PORT_TESTS, ...BENCH_GATE_TESTS],
                },
            },
            {
                extends: true,
                test: {
                    name: 'serial-ports',
                    include: SERIAL_PORT_TESTS,
                    ...common,
                    fileParallelism: false,
                },
            },
            {
                extends: true,
                test: {
                    name: 'no-inlining',
                    include: NO_INLINING_TESTS,
                    ...common,
                    setupFiles: ['test/support/noInlining.ts'],
                    env: { AERON_TEST_NO_INLINING: '1' },
                },
            },
            {
                extends: true,
                test: {
                    name: 'bench-gate',
                    include: BENCH_GATE_TESTS,
                    ...common,
                    fileParallelism: false,
                    sequence: { groupOrder: 10 },
                },
            },
        ],
    },
});
