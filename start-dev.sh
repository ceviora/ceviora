#!/bin/bash

# Ceviora Local Development Environment Startup Script
# Usage: ./start-dev.sh [--reset-hard]
# Options:
#   --reset-hard  Perform a hard reset before starting (removes all data)

set -e

# Shared: write_fresh_dev_env
source "$(dirname "${BASH_SOURCE[0]}")/scripts/lib/dev-env-file.sh"

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

# Configuration
APP_URL="http://localhost:33000"
HARD_RESET=false

# Parse arguments
if [ "$1" == "--reset-hard" ]; then
    HARD_RESET=true
fi

echo -e "${BLUE}╔════════════════════════════════════════╗${NC}"
echo -e "${BLUE}║   Ceviora Local Development Environment║${NC}"
if [ "$HARD_RESET" = true ]; then
    echo -e "${BLUE}║      Hard Reset & Starting Up...       ║${NC}"
else
    echo -e "${BLUE}║            Starting Up...              ║${NC}"
fi
echo -e "${BLUE}╚════════════════════════════════════════╝${NC}"
echo ""

# docker-compose.dev.yml needs REDIS_PASSWORD (config/redis.conf no longer carries one). A hard reset writes a fresh
# .env that already has it; otherwise add a random one to an existing .env that lacks it (an existing value is kept), and a published value (denylist) is replaced with a random one.
if [ "$HARD_RESET" != true ]; then
    ensure_redis_password || exit 1
fi

# ============================================
# HARD RESET SECTION (if --reset-hard is used)
# ============================================
if [ "$HARD_RESET" = true ]; then
    echo -e "${RED}╔════════════════════════════════════════╗${NC}"
    echo -e "${RED}║         PERFORMING HARD RESET          ║${NC}"
    echo -e "${RED}╚════════════════════════════════════════╝${NC}"
    echo ""
    
    # Kill any running Next.js processes
    if lsof -i :33000 &>/dev/null; then
        echo -e "${BLUE}🛑 Stopping development server...${NC}"
        kill $(lsof -t -i:33000) 2>/dev/null || true
        sleep 2
    fi
    
    # Confirmation
    echo -e "${RED}⚠️  WARNING: This will delete ALL local data including:${NC}"
    echo -e "  • Node modules"
    echo -e "  • Build cache"
    echo -e "  • Database data (if using Docker)"
    echo -e "  • Environment variables (.env files)"
    echo ""
    read -p "Are you absolutely sure? Type 'yes' to confirm: " confirmation
    if [ "$confirmation" != "yes" ]; then
        echo -e "${YELLOW}Reset cancelled. Exiting.${NC}"
        exit 0
    fi
    
    # Clear the build caches
    echo -e "${BLUE}🧹 Clearing all caches...${NC}"
    rm -rf .next .turbo .parcel-cache node_modules/.cache 2>/dev/null || true
    
    # Remove node_modules
    echo -e "${RED}🗑️  Removing node_modules...${NC}"
    rm -rf node_modules 2>/dev/null || true
    
    # Remove environment files
    echo -e "${RED}🔑 Removing environment files...${NC}"
    rm -f .env .env.local .env.development .env.production 2>/dev/null || true
    
    # Create fresh .env file (before `down -v`: compose does not run without its passwords, and the volumes would stay)
    echo -e "${YELLOW}📝 Creating fresh .env file...${NC}"
    write_fresh_dev_env
    echo -e "${GREEN}  ✓ Created fresh .env file${NC}"
    
    # Handle Docker services
    if docker info > /dev/null 2>&1; then
        echo -e "${RED}🐳 Removing all Docker containers and volumes...${NC}"
        docker compose -f docker-compose.dev.yml down -v 2>/dev/null || true
    fi
    
    echo -e "${GREEN}╔════════════════════════════════════════╗${NC}"
    echo -e "${GREEN}║    Hard Reset Complete! 🎉             ║${NC}"
    echo -e "${GREEN}╚════════════════════════════════════╝${NC}"
    echo ""
    
    # Start Docker services after hard reset
    if docker info > /dev/null 2>&1; then
        echo -e "${BLUE}🐳 Starting fresh database services...${NC}"
        # Force remove any existing containers with same names
        docker rm -f ceviora-postgres ceviora-redis 2>/dev/null || true
        docker compose -f docker-compose.dev.yml up -d postgres redis || {
            echo -e "${RED}❌ Failed to start Docker services${NC}"
            echo -e "${YELLOW}   Check 'docker compose logs' for details${NC}"
            exit 1
        }
        
        # Wait for services to be ready
        echo -e "${BLUE}⏳ Waiting for database services to be ready...${NC}"
        # Wait for PostgreSQL to be healthy
        max_attempts=30
        attempts=0
        while ! docker exec ceviora-postgres pg_isready -U ceviora 2>/dev/null; do
            attempts=$((attempts + 1))
            if [ $attempts -ge $max_attempts ]; then
                echo -e "${RED}❌ Database failed to start within 30 seconds${NC}"
                exit 1
            fi
            echo -e "${YELLOW}   Waiting for PostgreSQL... (${attempts}/${max_attempts})${NC}"
            sleep 1
        done
        echo -e "${GREEN}   ✓ PostgreSQL is ready${NC}"
        
        # Install dependencies first
        echo -e "${BLUE}📦 Installing dependencies...${NC}"
        if ! command -v pnpm &> /dev/null; then
            echo -e "${YELLOW}Installing pnpm first...${NC}"
            npm install -g pnpm
        fi
        pnpm install
        
        # Generate Prisma client
        echo -e "${BLUE}🔧 Generating Prisma client...${NC}"
        pnpm prisma generate
        
        # Initialize database
        echo -e "${BLUE}🗄️  Initializing database schema...${NC}"
        pnpm prisma db push
        
        echo -e "${BLUE}🌱 Seeding database...${NC}"
        pnpm prisma db seed
        
        echo -e "${GREEN}  ✓ Database initialized with seed data${NC}"
    fi
fi

# ============================================
# NORMAL STARTUP SECTION
# ============================================

# Check if Node.js is installed
if ! command -v node &> /dev/null; then
    echo -e "${RED}❌ Node.js is not installed!${NC}"
    echo "Please install the Node.js version in .nvmrc and try again."
    exit 1
fi

# Check Node.js version
# (the range of `engines` in package.json; earlier releases have vulnerabilities that a request to this server can reach)
if ! node -e 'const [a, b, c] = process.versions.node.split(".").map(Number); const min = { 22: [23, 4], 24: [22, 1], 26: [15, 1] }[a]; process.exit(!process.versions.node.includes("-") && (a >= 27 || (min && (b > min[0] || (b === min[0] && c >= min[1])))) ? 0 : 1)'; then
    echo -e "${RED}❌ Node.js $(node -v) is not supported${NC}"
    echo "Use 22.23.4, 24.22.1 or 26.15.1 and later in each line (.nvmrc has the version we use)."
    exit 1
fi

# Check if pnpm is installed
if ! command -v pnpm &> /dev/null; then
    echo -e "${YELLOW}📦 Installing pnpm...${NC}"
    npm install -g pnpm
fi

# Install dependencies if needed (before the database: its first setup runs prisma)
if [ ! -d "node_modules" ]; then
    echo -e "${BLUE}📦 Installing dependencies...${NC}"
    pnpm install
fi

# Check if Docker is running for database services
if ! docker info > /dev/null 2>&1; then
    echo -e "${YELLOW}⚠️  Docker is not running${NC}"
    echo "Database services (PostgreSQL, Redis) will not be available."
    echo "Continue with local development only? (y/N)"
    read -n 1 -r
    echo
    if [[ ! $REPLY =~ ^[Yy]$ ]]; then
        exit 1
    fi
else
    # Start database services with Docker
    echo -e "${BLUE}🐳 Starting database services with Docker...${NC}"
    
    # Check if docker-compose file exists
    if [ -f "docker-compose.dev.yml" ]; then
        # Start only database services, not the app
        docker compose -f docker-compose.dev.yml up -d postgres redis || {
            echo -e "${YELLOW}⚠️  Could not start Docker services${NC}"
            echo "Continuing without database services..."
        }
        
        # Wait for services to be healthy
        echo -e "${BLUE}⏳ Waiting for database services...${NC}"
        sleep 2
        
        # Check service health (wait up to 30 s for the container's own health status; `docker ps | grep`
        # would also match the pilot / prod containers and "unhealthy")
        pg_health=""
        for _ in $(seq 1 30); do
            pg_health="$(docker inspect -f '{{.State.Health.Status}}' ceviora-postgres 2>/dev/null || true)"
            [ "$pg_health" = "healthy" ] && break
            sleep 1
        done
        if [ "$pg_health" = "healthy" ]; then
            echo -e "${GREEN}  ✓ PostgreSQL is ready${NC}"
            
            # Initialize database if needed (t = tables exist, f = empty, error = could not ask)
            echo -e "${BLUE}🗄️  Checking database...${NC}"
            pg_init=$(docker exec ceviora-postgres psql -U ceviora -d ceviora_dev -tAc "select to_regclass('public.users') is not null" 2>/dev/null) || pg_init=error
            if printf '%s\n' "$pg_init" | grep -qx t; then
                echo -e "${GREEN}  ✓ Database already initialized${NC}"
                echo -e "${BLUE}    (after changing prisma/schema.prisma, run: pnpm db:push)${NC}"
            elif printf '%s\n' "$pg_init" | grep -qx f; then
                echo -e "${YELLOW}  → Initializing database schema...${NC}"
                pnpm prisma db push
                pnpm prisma db seed
                echo -e "${GREEN}  ✓ Database initialized${NC}"
            else
                echo -e "${YELLOW}  ⚠️  Could not check the database; skipping schema initialization${NC}"
            fi
        else
            echo -e "${YELLOW}  ⚠️  PostgreSQL is not healthy (status: ${pg_health:-unknown}); skipping the database check${NC}"
        fi
        
        if docker ps | grep -q "ceviora-redis.*healthy" 2>/dev/null; then
            echo -e "${GREEN}  ✓ Redis is ready${NC}"
        fi
    fi
fi

# Check if dependencies are up to date
echo -e "${BLUE}🔍 Checking dependencies...${NC}"
# Skip dependency check if node_modules exists and package.json hasn't changed recently
if [ -d "node_modules" ] && [ "package.json" -ot "node_modules" ]; then
    echo -e "${GREEN}  ✓ Dependencies are up to date${NC}"
else
    echo -e "${BLUE}  → Installing/updating dependencies...${NC}"
    # Use --prefer-offline and pipe 'y' to avoid interactive prompts
    echo "y" | pnpm install --prefer-offline --silent 2>/dev/null || {
        echo -e "${YELLOW}⚠️  Some dependencies may be outdated${NC}"
    }
fi

# Generate Prisma client
echo -e "${BLUE}🔧 Generating Prisma client...${NC}"
pnpm prisma generate 2>/dev/null || {
    echo -e "${YELLOW}⚠️  Could not generate Prisma client${NC}"
    echo "Database features may not work properly"
}

# Clear the build cache
echo -e "${BLUE}🧹 Clearing build cache...${NC}"
rm -rf .next .turbo .parcel-cache node_modules/.cache 2>/dev/null || true

# Check if another process is using port 33000
if lsof -i :33000 &>/dev/null; then
    echo -e "${YELLOW}⚠️  Port 33000 is already in use${NC}"
    echo -e "${BLUE}🔄 Automatically stopping existing process...${NC}"
    # Automatically kill existing process without user confirmation
    kill $(lsof -t -i:33000) 2>/dev/null || true
    sleep 1
    
    # Double check if port is still in use
    if lsof -i :33000 &>/dev/null; then
        echo -e "${RED}❌ Could not stop existing process on port 33000${NC}"
        echo "Please manually stop the process and try again"
        exit 1
    else
        echo -e "${GREEN}✓ Port 33000 is now available${NC}"
    fi
fi

# Check Redis once the database services are up
if docker ps 2>/dev/null | grep -q "ceviora-postgres.*healthy"; then
    (
        sleep 5
        if docker exec ceviora-redis redis-cli ping 2>/dev/null | grep -q PONG; then
            echo -e "${GREEN}  ✓ Redis connection verified${NC}"
        fi
    ) &
fi

# Start development server
echo -e "${GREEN}🚀 Starting development server...${NC}"
echo ""
echo -e "${GREEN}╔════════════════════════════════════════╗${NC}"
echo -e "${GREEN}║   Local Development Environment Ready! ║${NC}"
echo -e "${GREEN}╚════════════════════════════════════════╝${NC}"
echo ""
echo -e "🌐 Application:     ${BLUE}${APP_URL}${NC}"

if docker ps 2>/dev/null | grep -q "ceviora-postgres"; then
    echo -e "🗄️  PostgreSQL:     ${BLUE}localhost:35433${NC}"
    echo -e "📦 Redis:          ${BLUE}localhost:36379${NC}"
    echo -e "📊 Prisma Studio:   ${BLUE}http://localhost:35555${NC} (if running)"
    echo ""
    echo -e "${YELLOW}Login accounts:${NC} admin@ceviora.local / user@ceviora.local"
    echo -e "  The passwords come from SEED_ADMIN_PASSWORD / SEED_USER_PASSWORD, or (when unset) from .env.seed.local (mode 600)"
    echo ""
else
    echo -e "${YELLOW}⚠️  Database services not available${NC}"
    echo -e "  Some features may not work"
fi

echo ""
echo -e "${YELLOW}Useful Commands:${NC}"
echo -e "${BLUE}General:${NC}"
echo -e "  Stop server:       Ctrl+C"
echo -e "  View database:     pnpm db:studio"
echo -e "  Restart services:  ./reset-dev.sh         (keeps the database, empties Redis)"
echo -e "  Full reset:        ./reset-dev.sh --hard  (deletes the database, .env and node_modules)"
echo ""
echo -e "${BLUE}Starting Next.js development server...${NC}"
echo ""

echo -e "${GREEN}📡 About to start pnpm dev...${NC}"

# Start Next.js development server
pnpm dev
