import { createFixtureRuntime } from '@meitheal/testkit';
import { runTransportConformance } from '../src/index.js';

// Phase 01 reference target: ProtocolHandler (real core logic) behind the in-process TEST transport.
// The loopback HTTP transport joins this suite in Phase 02.06.
runTransportConformance({
  name: 'in-process (core protocol handler)',
  create: () => {
    const { transport } = createFixtureRuntime();
    return {
      transport,
      sendRaw: transport.sendRaw,
      echoFunctionId: 'fixture.echo',
      acceptedSdkVersion: '0.0.0',
      availableCapability: { id: 'storage', version: '1.0.0' },
    };
  },
});
