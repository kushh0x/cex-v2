export const idempotencyScript = `

    local old = redis.call('GET', KEYS[1])

    if old then
        if old == ARGV[1] then
            return 0
        end
        return -1
    end

    redis.call('HINCRBY', KEYS[2], ARGV[2], ARGV[3])

    redis.call('SET', KEYS[1], ARGV[1], 'EX', 86400)

    return 1
`;