-- CreateEnum
CREATE TYPE "ExitStatus" AS ENUM ('OPEN', 'APPROVED', 'WITHDRAWN');

-- CreateTable
CREATE TABLE "EmployeeExit" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "activeKey" TEXT,
    "status" "ExitStatus" NOT NULL DEFAULT 'OPEN',
    "type" TEXT NOT NULL DEFAULT 'RESIGNATION',
    "noticeDate" DATE,
    "lastWorkingDay" DATE NOT NULL,
    "reason" TEXT,
    "previousStatus" "EmployeeStatus" NOT NULL,
    "previousLastDay" DATE,
    "includeSalary" BOOLEAN NOT NULL DEFAULT true,
    "lopDays" DECIMAL(5,2) NOT NULL DEFAULT 0,
    "overtime" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "bonus" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "tdsOverride" DECIMAL(14,2),
    "leaveDays" DECIMAL(5,2) NOT NULL DEFAULT 0,
    "noticeDays" DECIMAL(5,2) NOT NULL DEFAULT 0,
    "dayRate" DECIMAL(14,2),
    "gratuity" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "otherEarning" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "otherEarningLabel" TEXT,
    "advance" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "otherDeduction" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "otherDeductionLabel" TEXT,
    "settlement" JSONB,
    "salaryMonth" TEXT,
    "company" JSONB,
    "authorization" JSONB,
    "employeeSnapshot" JSONB,
    "approvedAt" TIMESTAMP(3),
    "approvedById" TEXT,
    "overrideReason" TEXT,
    "reopenReason" TEXT,
    "paidAt" DATE,
    "paymentReference" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EmployeeExit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExitTask" (
    "id" TEXT NOT NULL,
    "exitId" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "sort" INTEGER NOT NULL DEFAULT 0,
    "doneAt" TIMESTAMP(3),
    "doneById" TEXT,

    CONSTRAINT "ExitTask_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EmployeeLetter" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "exitId" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "issueDate" DATE NOT NULL,
    "body" TEXT NOT NULL,
    "company" JSONB NOT NULL,
    "authorization" JSONB NOT NULL,
    "cancelledAt" TIMESTAMP(3),
    "cancelReason" TEXT,
    "issuedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmployeeLetter_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "EmployeeExit_activeKey_key" ON "EmployeeExit"("activeKey");

-- CreateIndex
CREATE INDEX "EmployeeExit_tenantId_status_idx" ON "EmployeeExit"("tenantId", "status");

-- CreateIndex
CREATE INDEX "EmployeeExit_employeeId_idx" ON "EmployeeExit"("employeeId");

-- CreateIndex
CREATE INDEX "ExitTask_exitId_idx" ON "ExitTask"("exitId");

-- CreateIndex
CREATE INDEX "EmployeeLetter_exitId_idx" ON "EmployeeLetter"("exitId");

-- CreateIndex
CREATE UNIQUE INDEX "EmployeeLetter_tenantId_number_key" ON "EmployeeLetter"("tenantId", "number");

-- AddForeignKey
ALTER TABLE "EmployeeExit" ADD CONSTRAINT "EmployeeExit_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExitTask" ADD CONSTRAINT "ExitTask_exitId_fkey" FOREIGN KEY ("exitId") REFERENCES "EmployeeExit"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmployeeLetter" ADD CONSTRAINT "EmployeeLetter_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmployeeLetter" ADD CONSTRAINT "EmployeeLetter_exitId_fkey" FOREIGN KEY ("exitId") REFERENCES "EmployeeExit"("id") ON DELETE CASCADE ON UPDATE CASCADE;

