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
// A selected list: each file that imports test/support/Allocation or is named *Allocation* is in it, or in
// NOT_IN_NO_INLINING with the reason (test/extra/support/NoInliningListExtraTest checks both).
export const NO_INLINING_TESTS: readonly string[] = [
    'test/extra/agrona/AgentAllocationTest.test.ts',
    'test/extra/agrona/AgentRunnerBatchingAllocationTest.test.ts',
    'test/extra/agrona/collections/LongHalvesMapsExtraTest.test.ts',
    'test/extra/agrona/CollectionsHotPathAllocationTest.test.ts',
    'test/extra/agrona/concurrent/broadcast/BroadcastHotPathAllocationTest.test.ts',
    'test/extra/agrona/concurrent/SharedAtomicsExtraTest.test.ts',
    'test/extra/agrona/concurrent/SharedLongAtomicsExtraTest.test.ts',
    'test/extra/agrona/concurrent/UnsafeBufferIntFieldsAllocationTest.test.ts',
    'test/extra/agrona/HashSetsHotPathAllocationTest.test.ts',
    'test/extra/agrona/SetMemoryZeroExtraTest.test.ts',
    'test/extra/client/AssemblersHotPathAllocationTest.test.ts',
    'test/extra/client/ClientConductorAllocationTest.test.ts',
    'test/extra/client/command/CommandFlyweightsHotPathAllocationTest.test.ts',
    'test/extra/client/logbuffer/LogBufferHotPathAllocationTest.test.ts',
    'test/extra/client/logbuffer/RawTailAddExtraTest.test.ts',
    'test/extra/client/logbuffer/RawTailAtomicityExtraTest.test.ts',
    'test/extra/client/logbuffer/TermReadersHotPathAllocationTest.test.ts',
    'test/extra/client/protocol/FlyweightsHotPathAllocationTest.test.ts',
    'test/extra/driver/ClientCommandAdapterAllocationTest.test.ts',
    'test/extra/driver/CongestionFlowControlExtraTest.test.ts',
    'test/extra/driver/DataPacketDispatcherAllocationTest.test.ts',
    'test/extra/driver/DriverConductorAllocationTest.test.ts',
    'test/extra/driver/EndToEndAllocationTest.test.ts',
    'test/extra/driver/LossRetransmitExtraTest.test.ts',
    'test/extra/driver/media/EndpointsHotPathAllocationTest.test.ts',
    'test/extra/driver/media/UdpChannelTransportExtraTest.test.ts',
    'test/extra/driver/media/UdpChannelTransportSendAllocationTest.test.ts',
    'test/extra/driver/MulticastFlowControlAllocationTest.test.ts',
    'test/extra/driver/NameResolutionExtraTest.test.ts',
    'test/extra/driver/NetworkPublicationAllocationTest.test.ts',
    'test/extra/driver/ByteCounterAllocationRegression.test.ts',
    'test/extra/driver/PublicationImageAllocationTest.test.ts',
    'test/extra/driver/PublicationImageLossAllocationTest.test.ts',
    'test/extra/driver/PublicationImageTimestampAllocationTest.test.ts',
    'test/extra/driver/status/DriverStatusSharedAllocationTest.test.ts',
];

/** The allocation tests that the project `no-inlining` does not run, each with the reason. */
export const NOT_IN_NO_INLINING: Readonly<Record<string, string>> = {
    'test/agrona/collections/Int2ObjectHashMapNotAvoidingAllocationTest.test.ts':
        'does not check allocation: a port of a Java test that has the name only',
    'test/extra/BoxedPositionRegression.test.ts': 'turns the inlining off itself',
    'test/extra/agrona/ConcurrentSupportExtraTest.test.ts':
        '`nanoTime()` of the system epoch clock returns a `number` above 2^31, allocation-free only where inlined (spec D17)',
    'test/extra/agrona/HotPathAllocationTest.test.ts':
        'its cases pass a `long`, a `double` or a `float` above the small integers straight to or from a call, a heap number by nature (spec D127)',
    'test/extra/agrona/LongLargePositionAllocationTest.test.ts':
        'its cases pass a `long`, a `double` or a `float` above the small integers straight to or from a call, a heap number by nature (spec D127)',
    'test/extra/agrona/concurrent/PlainLongAtomicsAllocationExtraTest.test.ts':
        'its cases pass a `long`, a `double` or a `float` above the small integers straight to or from a call, a heap number by nature (spec D127)',
    'test/extra/agrona/concurrent/SharedLongAtomicsAllocationExtraTest.test.ts':
        'its cases pass a `long`, a `double` or a `float` above the small integers straight to or from a call, a heap number by nature (spec D127)',
    'test/extra/agrona/concurrent/ringbuffer/RingBufferHotPathAllocationTest.test.ts':
        'takes 9 minutes with inlining off (measured: 559 s on node 25, load 15), and its 10 `LargePosition` cases are heap numbers by nature (spec D127)',
    'test/extra/agrona/concurrent/status/CountersLargePositionAllocationTest.test.ts':
        'its cases pass a `long`, a `double` or a `float` above the small integers straight to or from a call, a heap number by nature (spec D127)',
    'test/extra/client/ImageAllocationTest.test.ts': 'passes with inlining off, but takes 100 s more',
    'test/extra/client/PublicationAllocationTest.test.ts': 'passes with inlining off, but takes 70 s more',
    'test/extra/client/logbuffer/LogBufferLargePositionAllocationTest.test.ts':
        'its cases pass a `long`, a `double` or a `float` above the small integers straight to or from a call, a heap number by nature (spec D127)',
    'test/extra/driver/MulticastFlowControlInliningRegression.test.ts': 'turns the inlining off itself',
    'test/extra/driver/ReceiverLivenessTrackerInliningRegression.test.ts': 'turns the inlining off itself',
    'test/extra/driver/ext/LossGeneratorAllocationTest.test.ts':
        '`RandomLossGenerator`, a debug and test tool and no hot path, works in doubles across calls',
    'test/extra/driver/status/DriverStatusExtraTest.test.ts':
        'a clock near 2^40 is the argument of `measureAndUpdate`, a heap number by nature (spec D127, D141)',
    'test/extra/support/AllocationHelperRegression.test.ts': 'the test of the helper: its loops allocate on purpose',
    'test/extra/support/AllocationYoungGenerationRegression.test.ts':
        'the test of the helper: its loops allocate on purpose',
};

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
                    include: [...NO_INLINING_TESTS],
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
