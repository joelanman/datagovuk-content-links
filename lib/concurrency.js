function delay(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

function pLimit(concurrency) {
	const queue = []
	let active = 0
	const next = () => {
		if (queue.length > 0 && active < concurrency) {
			active++
			queue.shift()()
		}
	}
	return (fn) =>
		new Promise((resolve, reject) => {
			const run = () => {
				fn()
					.then(resolve, reject)
					.finally(() => {
						active--
						next()
					})
			}
			queue.push(run)
			next()
		})
}

module.exports = { delay, pLimit }
