import { AwilixContainer, createContainer } from 'awilix'
import { mock } from 'vitest-mock-extended'

import { Logger } from '@diia-inhouse/types'

import { DepsType, ServiceContext, asValue } from '../../src'
import { ApplicationHooks } from '../../src/applicationHooks'

class Deferred {
    readonly promise: Promise<void>

    resolve!: () => void

    constructor() {
        this.promise = new Promise<void>((resolve) => {
            this.resolve = resolve
        })
    }
}

class TestHooks extends ApplicationHooks<ServiceContext> {
    container?: AwilixContainer<DepsType<ServiceContext>>

    protected asyncCommunicationClasses = [EventBus, LegacyQueue]

    start(): Promise<unknown> {
        return this.runOnStartHooks()
    }

    stop(): Promise<void> {
        return this.runOnStopHooks()
    }
}

let calls: string[] = []

class EnvService {
    async onInit(): Promise<void> {
        calls.push('EnvService.onInit')
    }
}

class HealthCheck {
    async onInit(): Promise<void> {
        calls.push('HealthCheck.onInit')
    }

    async onDestroy(): Promise<void> {
        calls.push('HealthCheck.onDestroy')
    }
}

class Db {
    constructor(private readonly initGate?: Deferred) {}

    async onInit(): Promise<void> {
        calls.push('Db.onInit')
        await this.initGate?.promise
    }

    async onDestroy(): Promise<void> {
        calls.push('Db.onDestroy')
    }
}

class GrpcService {
    async onInit(): Promise<void> {
        calls.push('GrpcService.onInit')
    }

    async onDestroy(): Promise<void> {
        calls.push('GrpcService.onDestroy')
    }
}

class EventBus {
    constructor(
        private readonly readyGate?: Deferred,
        private readonly shutdownError?: Error,
        private readonly readyError?: Error,
    ) {}

    async onInit(): Promise<void> {
        calls.push('EventBus.onInit')
    }

    async onApplicationReady(): Promise<void> {
        calls.push('EventBus.onApplicationReady:start')
        await this.readyGate?.promise
        if (this.readyError) {
            throw this.readyError
        }

        calls.push('EventBus.onApplicationReady:end')
    }

    async onBeforeApplicationShutdown(): Promise<void> {
        calls.push('EventBus.onBeforeApplicationShutdown')
        if (this.shutdownError) {
            throw this.shutdownError
        }
    }

    async onDestroy(): Promise<void> {
        calls.push('EventBus.onDestroy')
    }
}

class LegacyQueue {
    async onInit(): Promise<void> {
        calls.push('LegacyQueue.onInit')
    }

    async onDestroy(): Promise<void> {
        calls.push('LegacyQueue.onDestroy')
    }
}

function createHooks(registrations: Record<string, object>): TestHooks {
    const hooks = new TestHooks()
    const container = createContainer<DepsType<ServiceContext>>()
    const entries = Object.fromEntries(Object.entries(registrations).map(([name, value]) => [name, asValue(value)]))

    container.register({ logger: asValue(mock<Logger>()), ...entries })
    hooks.container = container

    return hooks
}

function waitFor(condition: () => boolean): Promise<void> {
    return new Promise<void>((resolve) => {
        const check = (): void => {
            if (condition()) {
                resolve()

                return
            }

            setImmediate(check)
        }

        check()
    })
}

describe(ApplicationHooks.name, () => {
    beforeEach(() => {
        calls = []
    })

    it('starts queue classes with onApplicationReady first and their consumers after everything else', async () => {
        // Arrange
        const hooks = createHooks({
            grpcService: new GrpcService(),
            db: new Db(),
            eventBus: new EventBus(),
            envService: new EnvService(),
        })

        // Act
        await hooks.start()

        // Assert
        expect(calls).toEqual([
            'EnvService.onInit',
            'EventBus.onInit',
            'Db.onInit',
            'GrpcService.onInit',
            'EventBus.onApplicationReady:start',
            'EventBus.onApplicationReady:end',
        ])
    })

    it('keeps queue classes without onApplicationReady after the sync transports', async () => {
        // Arrange
        const hooks = createHooks({
            legacyQueue: new LegacyQueue(),
            grpcService: new GrpcService(),
            db: new Db(),
        })

        // Act
        await hooks.start()

        // Assert
        expect(calls).toEqual(['Db.onInit', 'GrpcService.onInit', 'LegacyQueue.onInit'])
    })

    it('runs onBeforeApplicationShutdown before any onDestroy, and closes hook-capable queue classes after servers and stores', async () => {
        // Arrange
        const hooks = createHooks({
            eventBus: new EventBus(),
            db: new Db(),
            grpcService: new GrpcService(),
        })

        // Act
        await hooks.stop()

        // Assert
        expect(calls).toEqual(['EventBus.onBeforeApplicationShutdown', 'GrpcService.onDestroy', 'Db.onDestroy', 'EventBus.onDestroy'])
    })

    it('destroys queue classes without onApplicationReady first', async () => {
        // Arrange
        const hooks = createHooks({
            db: new Db(),
            grpcService: new GrpcService(),
            legacyQueue: new LegacyQueue(),
        })

        // Act
        await hooks.stop()

        // Assert
        expect(calls).toEqual(['LegacyQueue.onDestroy', 'GrpcService.onDestroy', 'Db.onDestroy'])
    })

    it('starts HealthCheck after EnvService and before the queue publishers', async () => {
        // Arrange
        const hooks = createHooks({
            eventBus: new EventBus(),
            healthCheck: new HealthCheck(),
            envService: new EnvService(),
        })

        // Act
        await hooks.start()

        // Assert
        expect(calls.slice(0, 3)).toEqual(['EnvService.onInit', 'HealthCheck.onInit', 'EventBus.onInit'])
    })

    it('destroys HealthCheck after the queue classes', async () => {
        // Arrange
        const hooks = createHooks({
            healthCheck: new HealthCheck(),
            eventBus: new EventBus(),
            db: new Db(),
        })

        // Act
        await hooks.stop()

        // Assert
        expect(calls.indexOf('HealthCheck.onDestroy')).toBeGreaterThan(calls.indexOf('EventBus.onDestroy'))
    })

    it('still runs onDestroy hooks when onBeforeApplicationShutdown fails and reports the failure', async () => {
        // Arrange
        const hooks = createHooks({
            eventBus: new EventBus(undefined, new Error('drain failed')),
            db: new Db(),
        })

        // Act
        const result = hooks.stop()

        // Assert
        await expect(result).rejects.toBeInstanceOf(AggregateError)
        expect(calls).toContain('Db.onDestroy')
    })

    it('waits for a running onApplicationReady before onBeforeApplicationShutdown', async () => {
        // Arrange
        const readyGate = new Deferred()
        const hooks = createHooks({ eventBus: new EventBus(readyGate) })
        const started = hooks.start()

        await waitFor(() => calls.includes('EventBus.onApplicationReady:start'))

        // Act
        const stopped = hooks.stop()

        readyGate.resolve()

        await Promise.all([started, stopped])

        // Assert
        expect(calls.indexOf('EventBus.onApplicationReady:end')).toBeLessThan(calls.indexOf('EventBus.onBeforeApplicationShutdown'))
    })

    it('does not run onApplicationReady when shutdown started during startup', async () => {
        // Arrange
        const initGate = new Deferred()
        const hooks = createHooks({ db: new Db(initGate), eventBus: new EventBus() })
        const started = hooks.start()

        await waitFor(() => calls.includes('Db.onInit'))

        // Act
        const stopped = hooks.stop()

        initGate.resolve()

        await Promise.all([started, stopped])

        // Assert
        expect(calls).not.toContain('EventBus.onApplicationReady:start')
    })

    it('fails startup with the onApplicationReady error and lets shutdown wait for it without throwing', async () => {
        // Arrange
        const readyGate = new Deferred()
        const readyError = new Error('subscribe failed')
        const hooks = createHooks({ eventBus: new EventBus(readyGate, undefined, readyError) })
        const started = hooks.start()

        await waitFor(() => calls.includes('EventBus.onApplicationReady:start'))

        // Act
        const stopped = hooks.stop()

        readyGate.resolve()

        // Assert
        await expect(started).rejects.toBe(readyError)
        await expect(stopped).resolves.toBeUndefined()
        expect(calls).toContain('EventBus.onBeforeApplicationShutdown')
    })
})
