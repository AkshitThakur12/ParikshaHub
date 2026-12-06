.PHONY: up down logs test scenarios loadtest scale-scoring

up:
	docker compose up -d --build

down:
	docker compose down -v

logs:
	docker compose logs -f --tail=100

test:
	npm run test:unit && npm run test:property

scenarios:
	npm run scenarios

loadtest:
	npm run loadtest

scale-scoring:
	docker compose up -d --scale scoring-worker=3

