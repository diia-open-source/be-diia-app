import { AwilixContainer, InjectionMode, asClass, asValue, createContainer } from 'awilix'
import { mock } from 'vitest-mock-extended'

import { EventBus, ExportConfig, Queue, RabbitMQProvider } from '@diia-inhouse/diia-queue'
import { EnvService } from '@diia-inhouse/env'
import { Logger } from '@diia-inhouse/types'

import { getBaseDeps } from '../../src/baseDeps'

describe('getBaseDeps queue classes', () => {
    const exportConfig: ExportConfig = {
        queues: {},
        rabbit: { connection: {}, listenerOptions: {} },
        topics: {},
        service: { subscribe: [] },
        portalEvents: [],
    }

    async function setup(): Promise<{ container: AwilixContainer; provider: RabbitMQProvider }> {
        const provider = mock<RabbitMQProvider>()

        provider.getConfig.mockReturnValue(exportConfig)
        provider.getMessageBrokerServiceConfig.mockReturnValue({ queuesOptions: [], exchangesOptions: [] })
        provider.waitForInFlightMessages.mockResolvedValue(0)

        const queue = mock<Queue>()

        queue.makeInternalRabbitMQProvider.mockReturnValue(provider)
        queue.makeExternalRabbitMQProvider.mockReturnValue(provider)

        const container = createContainer({ injectionMode: InjectionMode.CLASSIC })

        container.register(
            await getBaseDeps({
                rabbit: {
                    serviceRulesConfig: { topicsConfig: { internal: {}, external: {} }, queuesConfig: { internal: {} } },
                    internal: { connection: {}, listenerOptions: {}, queueName: 'Q', scheduledTaskQueueName: 'ScheduledQ' },
                    external: { connection: {}, listenerOptions: {} },
                },
            }),
        )
        container.register({
            queue: asValue(queue),
            logger: asValue(mock<Logger>()),
            hostName: asValue('host'),
            systemServiceName: asValue('system-service'),
            serviceName: asValue('service'),
            envService: asValue(mock<EnvService>()),
            eventMessageHandler: asValue({}),
            eventListenerList: asValue([]),
            taskList: asValue([]),
            scheduledTaskList: asValue([]),
            externalEventListenerList: asValue([]),
        })

        return { container, provider }
    }

    it.each(['eventBus', 'task', 'scheduledTask', 'externalEventBus'])('resolves %s in hook mode', async (name) => {
        // Arrange
        const { container, provider } = await setup()

        // Act
        await container.resolve<{ onDestroy(): Promise<void> }>(name).onDestroy()

        // Assert
        expect(provider.close).toHaveBeenCalledOnce()
    })

    it('resolves EventBus in legacy mode when the injector does not pass useApplicationHooks', async () => {
        // Arrange
        const { container, provider } = await setup()

        container.register({
            legacyEventBus: asClass(EventBus, {
                injector: () => ({ queueProvider: provider, queueName: 'Q' }),
            }).singleton(),
        })

        // Act
        await container.resolve<EventBus>('legacyEventBus').onDestroy()

        // Assert
        expect(provider.close).not.toHaveBeenCalled()
        expect(provider.waitForInFlightMessages).toHaveBeenCalledWith(10000)
    })
})
