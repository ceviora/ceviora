#!/bin/bash

# Ceviora Local Development Environment Reset Script
# Usage: ./reset-dev.sh [--hard]
# Options:
#   --hard  Remove all data including node_modules and environment variables

set -e

# Shared: write_fresh_dev_env
source "$(dirname "${BASH_SOURCE[0]}")/scripts/lib/dev-env-file.sh"
source "$(dirname "${BASH_SOURCE[0]}")/scripts/lib/dev-db-checks.sh"

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
NC='\033[0m' # No Color

# Configuration
HARD_RESET=false

# Parse arguments
if [ "$1" == "--hard" ]; then
    HARD_RESET=true
fi

echo -e "${BLUE}╔════════════════════════════════════════╗${NC}"
echo -e "${BLUE}║   Ceviora Local Development Environment║${NC}"
if [ "$HARD_RESET" = true ]; then
    echo -e "${BLUE}║         HARD RESET (--hard)            ║${NC}"
else
    echo -e "${BLUE}║            Soft Reset                  ║${NC}"
fi
echo -e "${BLUE}╚════════════════════════════════════════╝${NC}"
echo ""

# Kill any running Next.js processes
if lsof -i :33000 &>/dev/null; then
    echo -e "${BLUE}🛑 Stopping development server...${NC}"
    kill $(lsof -t -i:33000) 2>/dev/null || true
    sleep 2
fi

# Confirmation
if [ "$HARD_RESET" = true ]; then
    echo -e "${RED}⚠️  WARNING: This will delete ALL local data including:${NC}"
    echo -e "  • Node modules"
    echo -e "  • Build cache"
    echo -e "  • Database data (if using Docker)"
    echo -e "  • Environment variables (.env files)"
    echo ""
    read -p "Are you absolutely sure? Type 'yes' to confirm: " confirmation
    if [ "$confirmation" != "yes" ]; then
        echo -e "${YELLOW}Reset cancelled.${NC}"
        exit 0
    fi
else
    echo -e "${YELLOW}This will:${NC}"
    echo -e "  • Clear build cache"
    echo -e "  • Restart the database services (the data volume is kept; --hard is what deletes it)"
    echo -e "  • Empty Redis (every queued job is lost)"
    echo -e "  • Reinstall dependencies"
    echo -e "  • Apply the schema (prisma db push)"
    echo ""
    read -p "Continue? (y/N): " -n 1 -r
    echo
    if [[ ! $REPLY =~ ^[Yy]$ ]]; then
        echo -e "${YELLOW}Reset cancelled.${NC}"
        exit 0
    fi
fi

# Clear build cache
echo -e "${BLUE}🧹 Clearing build cache...${NC}"
rm -rf .next .turbo .parcel-cache node_modules/.cache 2>/dev/null || true

# Clear BullMQ and Redis data for crawler queues
echo -e "${BLUE}🔧 Clearing crawler queue data...${NC}"
if docker ps 2>/dev/null | grep -q "ceviora-redis"; then
    docker exec ceviora-redis redis-cli FLUSHDB 2>/dev/null || true
    echo -e "${GREEN}  ✓ Crawler queues cleared${NC}"
fi

if [ "$HARD_RESET" = true ]; then
    # Hard reset: Remove everything
    echo -e "${RED}🗑️  Removing node_modules...${NC}"
    rm -rf node_modules 2>/dev/null || true
    
    echo -e "${RED}🔑 Removing environment files...${NC}"
    rm -f .env .env.local .env.development .env.production 2>/dev/null || true
    
    # Create fresh .env file
    echo -e "${YELLOW}📝 Creating fresh .env file...${NC}"
    write_fresh_dev_env
    echo -e "${GREEN}  ✓ Created fresh .env file${NC}"
fi

# docker-compose.dev.yml needs REDIS_PASSWORD: add a random one to an existing .env that lacks it (a hard reset wrote
# a fresh .env that has it already)
if [ "$HARD_RESET" != true ]; then
    ensure_redis_password || exit 1
fi

# Handle Docker services if available
if docker info > /dev/null 2>&1; then
    echo -e "${BLUE}🐳 Managing Docker services...${NC}"
    
    if [ "$HARD_RESET" = true ]; then
        # Stop and remove all containers and volumes
        echo -e "${RED}🗑️  Removing all Docker containers and volumes...${NC}"
        docker compose -f docker-compose.dev.yml down -v 2>/dev/null || true
    else
        # Just restart database services: the containers are recreated, the volumes (and so the data) are kept
        echo -e "${YELLOW}↻ Restarting database services (data volume kept)...${NC}"
        docker compose -f docker-compose.dev.yml stop postgres redis 2>/dev/null || true
        docker compose -f docker-compose.dev.yml rm -f postgres redis 2>/dev/null || true
    fi
    
    # Start fresh database services
    echo -e "${GREEN}🚀 Starting fresh database services...${NC}"
    docker compose -f docker-compose.dev.yml up -d postgres redis || {
        echo -e "${YELLOW}⚠️  Could not start Docker services${NC}"
        echo "Continuing without database services..."
    }
    
    # Wait for services
    echo -e "${BLUE}⏳ Waiting for database services...${NC}"
    sleep 5
fi

# Install dependencies
echo -e "${BLUE}📦 Installing dependencies...${NC}"
if ! command -v pnpm &> /dev/null; then
    echo -e "${YELLOW}Installing pnpm first...${NC}"
    npm install -g pnpm
fi
pnpm install

# Generate Prisma client
echo -e "${BLUE}🔧 Generating Prisma client...${NC}"
pnpm prisma generate 2>/dev/null || {
    echo -e "${YELLOW}⚠️  Could not generate Prisma client${NC}"
}

# Initialize database if Docker is available
if docker ps 2>/dev/null | grep -q "ceviora-postgres"; then
    echo -e "${BLUE}🗄️  Initializing database...${NC}"
    
    # Push schema
    pnpm prisma db push 2>/dev/null || {
        echo -e "${YELLOW}⚠️  Could not push database schema${NC}"
    }
    
    # Seed database (the seed is not idempotent: a soft reset keeps the data, so seed only an empty database)
    seed_needed=true
    if [ "$HARD_RESET" != true ]; then
        users_count="$(count_public_users ceviora-postgres ceviora_dev ceviora)"
        if [ "$users_count" = "unknown" ]; then
            # fail closed: seeding a database that may hold data would duplicate rows
            seed_needed=false
            echo -e "${YELLOW}⚠️  Could not count public.users as the app role; seed skipped (run: pnpm prisma db seed, if the database is empty)${NC}"
        elif [ "${users_count:-0}" -gt 0 ] 2>/dev/null; then
            seed_needed=false
        fi
    fi
    if [ "$seed_needed" = true ]; then
        echo -e "${BLUE}🌱 Seeding database...${NC}"
        pnpm prisma db seed 2>/dev/null || {
            echo -e "${YELLOW}⚠️  Could not seed database${NC}"
        }
    else
        [ "$users_count" = "unknown" ] || echo -e "${GREEN}  ✓ Database already has data; seed skipped${NC}"
    fi
    
    echo -e "${GREEN}  ✓ Database initialized${NC}"
fi

# Display completion message
echo ""
if [ "$HARD_RESET" = true ]; then
    echo -e "${GREEN}╔════════════════════════════════════════╗${NC}"
    echo -e "${GREEN}║    Hard Reset Complete! 🎉             ║${NC}"
    echo -e "${GREEN}╚════════════════════════════════════════╝${NC}"
    echo ""
    echo -e "${CYAN}Environment has been completely reset.${NC}"
else
    echo -e "${GREEN}╔════════════════════════════════════════╗${NC}"
    echo -e "${GREEN}║    Soft Reset Complete! ✨             ║${NC}"
    echo -e "${GREEN}╚════════════════════════════════════════╝${NC}"
fi

echo ""
echo -e "${YELLOW}Next steps:${NC}"
echo -e "  1. Run ${BLUE}./start-dev.sh${NC} to start the development server"
echo -e "  2. Access the application at ${BLUE}http://localhost:33000${NC}"

if docker ps 2>/dev/null | grep -q "ceviora-postgres"; then
    echo -e "  3. Login accounts: ${BLUE}admin@ceviora.local${NC} / ${BLUE}user@ceviora.local${NC}"
    echo -e "     Passwords: SEED_ADMIN_PASSWORD / SEED_USER_PASSWORD, or (when unset) .env.seed.local (mode 600)"
fi

echo ""
echo -e "${BLUE}Troubleshooting:${NC}"
echo -e "  • Reset queues: docker exec ceviora-redis redis-cli FLUSHDB"
echo -e "  • Full reset: ./reset-dev.sh --hard && ./start-dev.sh"
echo ""
