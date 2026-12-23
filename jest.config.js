module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  coverageDirectory: 'coverage',
  collectCoverageFrom: [
    'index.ts',
    'lib/**/*.ts',
    '!lib/**/*.d.ts'
  ],
  testMatch: [
    '**/test/**/*.test.ts'
  ],
  moduleFileExtensions: ['ts', 'js', 'json'],
  verbose: true,
  coverageThreshold: {
    // The parts of the plugin that are covered by the plugin's own use of them.
    './index.ts': { statements: 90, branches: 75, functions: 90, lines: 90 },
    './lib/*.ts': { statements: 85, branches: 75, functions: 85, lines: 85 },
    './lib/utils/*.ts': { statements: 85, branches: 80, functions: 85, lines: 85 },
    './lib/modules/device.ts': { statements: 75, branches: 50, functions: 80, lines: 75 },
    './lib/modules/http-auth.ts': { statements: 90, branches: 80, functions: 95, lines: 90 },
    './lib/modules/http-client.ts': { statements: 90, branches: 75, functions: 95, lines: 90 },
    './lib/modules/soap.ts': { statements: 85, branches: 75, functions: 90, lines: 85 },
    // Bindings for complete ONVIF services, of which the plugin uses a few calls.
    './lib/modules/service-device.ts': { statements: 8, branches: 8, functions: 1, lines: 8 },
    './lib/modules/service-events.ts': { statements: 44, branches: 29, functions: 24, lines: 44 },
    './lib/modules/service-media.ts': { statements: 9, branches: 3, functions: 2, lines: 9 },
    './lib/modules/service-ptz.ts': { statements: 13, branches: 6, functions: 5, lines: 13 }
  }
};
