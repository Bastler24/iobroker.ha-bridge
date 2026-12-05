'use strict';

/*
 * ioBroker.ha-bridge
 * Publishes ioBroker datapoints to MQTT with Home Assistant MQTT Discovery,
 * so the entities show up in Home Assistant without any YAML.
 * Datapoints are enabled through the gear icon (custom settings) in the Objects tab.
 */

const utils = require('@iobroker/adapter-core');
const mqtt = require('mqtt');

const COMPONENTS = ['sensor', 'binary_sensor', 'switch'];
const TRUE_STRINGS = ['true', '1', 'on', 'yes', 'an', 'ein'];

class HaBridge extends utils.Adapter {
    constructor(options) {
        super({ ...options, name: 'ha-bridge' });

        this.client = null;
        this.mqttConnected = false;
        this.isStopping = false;
        /** @type {Map<string, object>} ioBroker id -> entity */
        this.entities = new Map();
        /** @type {Map<string, string>} command topic -> ioBroker id */
        this.commandTopics = new Map();
        this.lastError = '';

        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('objectChange', this.onObjectChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    // ------------------------------------------------------------------
    // Lifecycle
    // ------------------------------------------------------------------
    async onReady() {
        await this.setStateAsync('info.connection', false, true);

        if (!this.config.host) {
            this.log.error('No MQTT broker host configured - please open the adapter settings.');
            return;
        }

        const trim = (s) => String(s || '').replace(/^\/+|\/+$/g, '');
        this.prefix = trim(this.config.topicPrefix) || 'iobroker_bridge';
        this.discoveryPrefix = trim(this.config.discoveryPrefix) || 'homeassistant';
        this.nodeId = `iobroker_ha_bridge_${this.instance}`;
        this.availTopic = `${this.prefix}/status`;
        this.retain = this.config.retain !== false;
        this.qos = [0, 1, 2].includes(Number(this.config.qos)) ? Number(this.config.qos) : 0;

        await this.loadEntities();
        await this.subscribeForeignObjectsAsync('*');
        this.connectMqtt();
    }

    onUnload(callback) {
        this.isStopping = true;
        try {
            if (this.client) {
                if (this.mqttConnected) {
                    this.client.publish(this.availTopic, 'offline', { retain: true, qos: 1 });
                }
                const timer = setTimeout(() => callback(), 2000);
                this.client.end(false, {}, () => {
                    clearTimeout(timer);
                    callback();
                });
                return;
            }
        } catch (err) {
            this.log.debug(`Error while stopping: ${err}`);
        }
        callback();
    }

    // ------------------------------------------------------------------
    // MQTT connection
    // ------------------------------------------------------------------
    connectMqtt() {
        const options = {
            protocol: this.config.ssl ? 'mqtts' : 'mqtt',
            host: this.config.host,
            port: Number(this.config.port) || 1883,
            clientId: this.nodeId,
            reconnectPeriod: 5000,
            connectTimeout: 15000,
            will: { topic: this.availTopic, payload: 'offline', retain: true, qos: 1 },
        };
        if (this.config.user) {
            options.username = this.config.user;
            options.password = this.config.password || '';
        }
        if (this.config.ssl) {
            options.rejectUnauthorized = this.config.rejectUnauthorized !== false;
        }

        this.client = mqtt.connect(options);

        this.client.on('connect', () => this.onMqttConnect());
        this.client.on('message', (topic, payload) => this.onMqttMessage(topic, payload.toString()));
        this.client.on('close', () => this.setConnected(false));
        this.client.on('error', (err) => {
            const msg = err && err.message ? err.message : String(err);
            if (msg !== this.lastError) {
                this.lastError = msg;
                this.log.warn(`MQTT error: ${msg}`);
            }
        });
    }

    setConnected(value) {
        if (this.mqttConnected === value) {
            return;
        }
        this.mqttConnected = value;
        if (!this.isStopping) {
            this.setState('info.connection', value, true);
        }
        if (value) {
            this.log.info(`Connected to MQTT broker ${this.config.host}:${this.config.port}`);
        } else if (!this.isStopping) {
            this.log.info('Disconnected from MQTT broker');
        }
    }

    onMqttConnect() {
        this.lastError = '';
        this.setConnected(true);

        const topics = [
            `${this.discoveryPrefix}/status`, // Home Assistant birth message
            `${this.discoveryPrefix}/+/${this.nodeId}/+/config`, // find stale discovery entries
            ...this.commandTopics.keys(),
        ];
        this.client.subscribe(topics, { qos: 1 }, (err) => {
            if (err) {
                this.log.warn(`Could not subscribe: ${err.message}`);
            }
        });

        this.republishAll();
    }

    publish(topic, payload, retain, qos) {
        if (!this.client || !this.mqttConnected) {
            return;
        }
        this.client.publish(topic, payload, { retain, qos: qos === undefined ? this.qos : qos }, (err) => {
            if (err) {
                this.log.warn(`Could not publish ${topic}: ${err.message}`);
            }
        });
    }

    republishAll() {
        this.publish(this.availTopic, 'online', true, 1);
        for (const entity of this.entities.values()) {
            this.publishEntity(entity);
        }
    }

    onMqttMessage(topic, payload) {
        // Home Assistant (re)started -> send discovery + values again
        if (topic === `${this.discoveryPrefix}/status`) {
            if (payload === 'online') {
                this.setTimeout(() => this.republishAll(), 2000 + Math.floor(Math.random() * 3000));
            }
            return;
        }

        // Command for a switch
        const id = this.commandTopics.get(topic);
        if (id) {
            this.handleCommand(id, payload).catch((err) => this.log.warn(`Command for ${id} failed: ${err}`));
            return;
        }

        // Retained discovery entry of ours that is no longer enabled -> remove it from HA
        if (
            payload !== '' &&
            topic.startsWith(`${this.discoveryPrefix}/`) &&
            topic.includes(`/${this.nodeId}/`) &&
            topic.endsWith('/config')
        ) {
            const known = [...this.entities.values()].some((e) => e.discoveryTopic === topic);
            if (!known) {
                this.log.debug(`Removing stale discovery entry ${topic}`);
                this.publish(topic, '', true, 1);
            }
        }
    }

    // ------------------------------------------------------------------
    // Entities (datapoints enabled via gear icon)
    // ------------------------------------------------------------------
    async loadEntities() {
        const view = await this.getObjectViewAsync('system', 'custom', {});
        for (const row of (view && view.rows) || []) {
            const cfg = row.value && row.value[this.namespace];
            if (!cfg || !cfg.enabled) {
                continue;
            }
            const obj = await this.getForeignObjectAsync(row.id);
            await this.applyCustom(row.id, obj);
        }
        this.log.info(`${this.entities.size} datapoint(s) enabled`);
    }

    async onObjectChange(id, obj) {
        if (!obj) {
            await this.removeEntity(id);
            return;
        }
        if (obj.type !== 'state') {
            return;
        }
        const cfg = obj.common && obj.common.custom && obj.common.custom[this.namespace];
        if (!this.entities.has(id) && !(cfg && cfg.enabled)) {
            return;
        }
        await this.applyCustom(id, obj);
    }

    async applyCustom(id, obj) {
        const cfg = obj && obj.common && obj.common.custom && obj.common.custom[this.namespace];
        if (!obj || obj.type !== 'state' || !cfg || !cfg.enabled) {
            await this.removeEntity(id);
            return;
        }

        const entity = this.buildEntity(id, obj, cfg);
        const old = this.entities.get(id);

        if (old) {
            // component or topics changed -> clean up the old entry first
            if (old.discoveryTopic !== entity.discoveryTopic) {
                this.publish(old.discoveryTopic, '', true, 1);
                this.publish(old.stateTopic, '', true, 1);
            }
            if (old.commandTopic && old.commandTopic !== entity.commandTopic) {
                this.commandTopics.delete(old.commandTopic);
                if (this.mqttConnected) {
                    this.client.unsubscribe(old.commandTopic);
                }
            }
        } else {
            await this.subscribeForeignStatesAsync(id);
        }

        this.entities.set(id, entity);
        if (entity.commandTopic) {
            this.commandTopics.set(entity.commandTopic, id);
            if (this.mqttConnected) {
                this.client.subscribe(entity.commandTopic, { qos: 1 });
            }
            if (obj.common.write === false) {
                this.log.warn(`${id} is not writable - the switch in Home Assistant will have no effect`);
            }
        }

        await this.publishEntity(entity);
    }

    async removeEntity(id) {
        const entity = this.entities.get(id);
        if (!entity) {
            return;
        }
        this.entities.delete(id);
        await this.unsubscribeForeignStatesAsync(id);
        if (entity.commandTopic) {
            this.commandTopics.delete(entity.commandTopic);
            if (this.mqttConnected) {
                this.client.unsubscribe(entity.commandTopic);
            }
        }
        // empty retained payload removes the entity in Home Assistant
        this.publish(entity.discoveryTopic, '', true, 1);
        this.publish(entity.stateTopic, '', true, 1);
        this.log.debug(`Removed ${id}`);
    }

    buildEntity(id, obj, cfg) {
        const component = COMPONENTS.includes(cfg.type) ? cfg.type : 'sensor';

        // topic part: dots become slashes, unusual characters are replaced
        const topicId = id.replace(/[^A-Za-z0-9_.-]/g, '_').replace(/\./g, '/');
        // object id for discovery: only [A-Za-z0-9_-]
        const objId = topicId.replace(/\//g, '__');

        let name = cfg.name && String(cfg.name).trim();
        if (!name) {
            const n = obj.common && obj.common.name;
            name = typeof n === 'object' && n ? n.de || n.en || Object.values(n)[0] : n;
        }
        if (!name) {
            name = id.split('.').pop();
        }

        const base = `${this.prefix}/${topicId}`;
        return {
            id,
            component,
            name: String(name),
            objId,
            unit: (cfg.unit && String(cfg.unit).trim()) || (obj.common && obj.common.unit) || '',
            deviceClass: (cfg.deviceClass && String(cfg.deviceClass).trim()) || '',
            stateClass: cfg.stateClass || '',
            stateTopic: `${base}/state`,
            commandTopic: component === 'switch' ? `${base}/set` : null,
            discoveryTopic: `${this.discoveryPrefix}/${component}/${this.nodeId}/${objId}/config`,
        };
    }

    discoveryPayload(entity) {
        const payload = {
            name: entity.name,
            unique_id: `${this.nodeId}_${entity.objId}`,
            state_topic: entity.stateTopic,
            availability_topic: this.availTopic,
            device: {
                identifiers: [this.nodeId],
                name: this.config.deviceName || 'ioBroker',
                manufacturer: 'ioBroker',
                model: 'ha-bridge',
            },
        };

        if (entity.component === 'sensor') {
            if (entity.unit) {
                payload.unit_of_measurement = entity.unit;
            }
            if (entity.deviceClass) {
                payload.device_class = entity.deviceClass;
            }
            if (entity.stateClass) {
                payload.state_class = entity.stateClass;
            }
        } else {
            payload.payload_on = 'ON';
            payload.payload_off = 'OFF';
            if (entity.deviceClass) {
                payload.device_class = entity.deviceClass;
            }
            if (entity.component === 'switch') {
                payload.command_topic = entity.commandTopic;
                payload.state_on = 'ON';
                payload.state_off = 'OFF';
            }
        }
        return payload;
    }

    async publishEntity(entity) {
        if (!this.mqttConnected) {
            return;
        }
        this.publish(entity.discoveryTopic, JSON.stringify(this.discoveryPayload(entity)), true, 1);
        const state = await this.getForeignStateAsync(entity.id);
        if (state) {
            this.publishState(entity, state.val);
        }
    }

    // ------------------------------------------------------------------
    // Values
    // ------------------------------------------------------------------
    onStateChange(id, state) {
        if (!state) {
            return;
        }
        const entity = this.entities.get(id);
        if (entity) {
            this.publishState(entity, state.val);
        }
    }

    publishState(entity, val) {
        const payload = this.formatValue(entity.component, val);
        if (payload === null) {
            return;
        }
        this.publish(entity.stateTopic, payload, this.retain);
    }

    formatValue(component, val) {
        if (val === null || val === undefined) {
            return null;
        }
        if (component === 'sensor') {
            return typeof val === 'object' ? JSON.stringify(val) : String(val);
        }
        const on =
            typeof val === 'string' ? TRUE_STRINGS.includes(val.trim().toLowerCase()) : Boolean(val);
        return on ? 'ON' : 'OFF';
    }

    /** Switch toggled in Home Assistant -> write to ioBroker. */
    async handleCommand(id, payload) {
        const obj = await this.getForeignObjectAsync(id);
        if (!obj) {
            return;
        }
        const on = payload.trim().toUpperCase() === 'ON';
        let val = on;
        switch (obj.common && obj.common.type) {
            case 'number':
                val = on ? 1 : 0;
                break;
            case 'string':
                val = on ? 'ON' : 'OFF';
                break;
            default:
                break;
        }
        await this.setForeignStateAsync(id, { val, ack: false });
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    module.exports = (options) => new HaBridge(options);
} else {
    // otherwise start the instance directly
    new HaBridge();
}
