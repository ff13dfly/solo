const createInstanceLogic = require('./instance');
const createProfileLogic  = require('./profile');
const createBarrierLogic  = require('./barrier');

module.exports = (redis, config, { relay } = {}) => {
    const instance = createInstanceLogic(redis, config, relay);
    const profile  = createProfileLogic(redis, config, relay, {
        onIndexMetaFieldsChanged: typeof instance.onProfileIndexFieldsChanged === 'function'
            ? instance.onProfileIndexFieldsChanged
            : null,
    });
    const barrier  = createBarrierLogic(redis, config, { relay, instanceLogic: instance });
    if (typeof instance.setBarrierLogic === 'function') {
        instance.setBarrierLogic(barrier);
    }
    return {
        instance,
        profile,
        barrier,
    };
};
